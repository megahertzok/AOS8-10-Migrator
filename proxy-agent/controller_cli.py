"""Run CLI commands on an AOS8 controller over SSH.

`ap convert ...` is an exec-mode CLI command that is run on the controller the APs
terminate on (HPE's examples all show it at that device's own "(host) [mynode] #"
prompt). It is NOT exposed as a REST configuration object: POSTing
/v1/configuration/object/ap_convert_* to a real Mobility Master answers
"Invalid object". So the conversion actions log in to each AP's anchor controller
over SSH and type the documented commands there instead.

AOS8's CLI needs an interactive shell (a bare exec channel isn't reliable), so this
opens one, turns paging off, sends each command and reads until the prompt returns.
"""

import re
import time

import paramiko

import debug_log
from ssh_client import KNOWN_HOSTS_PATH, _TrustOnFirstUsePolicy

# "(MD-1) [mynode] #", "(MD-1) *[mynode] #", "(MM) [mm] (config) #", "(host) >", and
# the bare form managed devices show: "(MD-1) *#" (confirmed on real hardware).
PROMPT_RE = re.compile(r"\([^()\r\n]+\)\s*\^?\*?\s*(\[[^\]\r\n]*\]\s*)?(\([^()\r\n]*\)\s*)?[#>]\s*$")
PASSWORD_RE = re.compile(r"[Pp]assword\s*:\s*$")
CONFIRM_RE = re.compile(r"(\[y/n\]|\(y/n\)|\[y\|n\])\s*:?\s*$", re.IGNORECASE)
# AOS reports a rejected command with a "% ..." line ("% Invalid input detected at
# '^' marker.", "% Incomplete command.") or a line starting with "Error".
# Also the plain-sentence refusals `ap convert` gives, e.g. (seen on real hardware)
# "An AP conversion has already been executed. You must cancel the previous
# conversion before executing another one."
ERROR_RE = re.compile(
    r"^\s*(%\s*\S.*|error\b.*|invalid\b.*|.*\bpermission denied\b.*"
    r"|.*\b(you must|already been executed|not allowed|is not supported|no such|not found|failed to|unable to)\b.*)$",
    re.IGNORECASE | re.MULTILINE,
)
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]")


class ControllerCLIError(Exception):
    pass


def _read_until(channel, patterns, timeout):
    """Read until the buffered output ends with one of `patterns`; return (text, pattern)."""
    deadline = time.time() + timeout
    buf = ""
    while time.time() < deadline:
        if channel.recv_ready():
            buf += channel.recv(65535).decode(errors="replace")
            tail = buf[-300:]
            for pattern in patterns:
                if pattern.search(tail):
                    return buf, pattern
        elif channel.closed or channel.exit_status_ready():
            raise ControllerCLIError(f"connection closed by the controller. Output so far: {buf.strip()[-400:]}")
        else:
            time.sleep(0.1)
    raise ControllerCLIError(f"timed out after {timeout}s waiting for the controller's prompt. Output so far: {buf.strip()[-400:]}")


def _clean(raw, command):
    """Drop the echoed command and the trailing prompt from a command's raw output."""
    text = ANSI_RE.sub("", raw.replace("\r", ""))
    lines = text.split("\n")
    if lines and command.strip() and command.strip() in lines[0]:
        lines = lines[1:]
    while lines and (not lines[-1].strip() or PROMPT_RE.search(lines[-1].strip())):
        lines = lines[:-1]
    return "\n".join(lines).strip()


def _refusal(output):
    """The controller's refusal line in a command's output, or None. The country-code
    WARNING `ap convert active` prints before its y/n question is not a refusal."""
    body = "\n".join(line for line in output.split("\n") if not line.strip().upper().startswith("WARNING"))
    found = ERROR_RE.search(body)
    return found.group(0).strip() if found else None


def run_commands(host, username, password, commands, port=22, timeout=15, command_timeout=90, prompt_password=None, stop_on_error=True):
    """Log in to a controller and run `commands` in order, stopping at the first one
    the controller rejects. Returns a list of {"command", "output", "error"} (error is
    None on success). `prompt_password` answers a "Password:" prompt raised by a
    command itself (an scp/ftp image server); it is never logged.

    Raises ControllerCLIError if the login itself fails or the account doesn't land
    in enable mode ("#")."""
    debug_log.log("Controller SSH", f"Connecting to {host}:{port} as {username} (password=***)")
    client = paramiko.SSHClient()
    if KNOWN_HOSTS_PATH.exists():
        client.load_host_keys(str(KNOWN_HOSTS_PATH))
    client.set_missing_host_key_policy(_TrustOnFirstUsePolicy())
    try:
        try:
            client.connect(
                host, port=port, username=username, password=password,
                timeout=timeout, banner_timeout=timeout, auth_timeout=timeout,
                look_for_keys=False, allow_agent=False,
            )
        except (paramiko.SSHException, OSError) as exc:
            raise ControllerCLIError(f"SSH login to controller {host} failed: {exc}") from exc
        channel = client.invoke_shell(width=250, height=1000)
        banner, _ = _read_until(channel, [PROMPT_RE], timeout)
        if banner.rstrip().endswith(">"):
            raise ControllerCLIError(
                f"SSH login to {host} landed in user mode ('>'), not enable mode ('#') -- this account can't run ap convert there"
            )
        channel.send("no paging\n")
        _read_until(channel, [PROMPT_RE], timeout)

        results = []
        for command in commands:
            debug_log.log("Controller SSH", f"{host}: {command}")
            channel.send(command + "\n")
            raw = ""
            while True:
                chunk, matched = _read_until(channel, [PROMPT_RE, PASSWORD_RE, CONFIRM_RE], command_timeout)
                raw += chunk
                if matched is PASSWORD_RE:
                    channel.send((prompt_password or "") + "\n")
                elif matched is CONFIRM_RE:
                    # The operator already confirmed this action in the GUI. AOS takes
                    # the single keypress; a newline after it would be read as an
                    # extra, empty command.
                    channel.send("y")
                else:
                    break
            output = _clean(raw, command)
            refusal = _refusal(output)
            results.append({"command": command, "output": output, "error": refusal})
            debug_log.log("Controller SSH", f"{host}: -> {output[:500] or '(no output)'}")
            if refusal and stop_on_error:
                break
        return results
    except (paramiko.SSHException, OSError) as exc:
        raise ControllerCLIError(f"SSH session to controller {host} failed: {exc}") from exc
    finally:
        client.close()


def parse_convert_status(output):
    """Pull the two facts the safety checks need out of `show ap convert-status`:
    the AP names on the controller's conversion list, and whether a conversion job
    is already Active. Layout confirmed on real hardware:

        AP Conversion Parameters ... "Status    Active"
        AP Names Listed for Conversion / ---- / AP Names / ---- / <one name per line> / <blank>
    """
    listed, active = [], False
    lines = output.replace("\r", "").split("\n")
    for line in lines:
        match = re.match(r"^\s*Status\s{2,}(\S+)\s*$", line)
        if match:
            active = match.group(1).strip().lower() == "active"
            break
    for index, line in enumerate(lines):
        if line.strip().lower() == "ap names listed for conversion":
            for entry in lines[index + 1:]:
                text = entry.strip()
                if not text:
                    if listed:
                        break
                    continue
                if set(text) <= set("-") or text.lower() == "ap names":
                    continue
                listed.append(text)
            break
    return {"listed": listed, "active": active}
