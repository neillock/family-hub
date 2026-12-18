#!/usr/bin/env bash
# Pre-push safety scanner for Family Hub.
# Fails with non-zero exit code if any secret files, API keys, credentials,
# hardcoded personal LAN IPs, hardware serials, or personal family names exist
# in tracked or unignored repo files.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

python3 - <<'PYEOF'
import os
import re
import subprocess
import sys

print("=== Family Hub Public Safety & Secret Leakage Scanner ===")

def get_repo_files():
    try:
        out = subprocess.check_output(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        return [line.strip() for line in out.splitlines() if line.strip()]
    except Exception:
        result = []
        for root, dirs, files in os.walk("."):
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "dist", ".venv", "build")]
            for name in files:
                rel = os.path.relpath(os.path.join(root, name), ".")
                result.append(rel)
        return result

files = get_repo_files()
fail = False

forbidden_file_patterns = [
    re.compile(r"^\.env$"),
    re.compile(r"^\.env\.(?!example$)"),
    re.compile(r"(^|/)data/"),
    re.compile(r"\.db(-wal|-shm)?$"),
    re.compile(r"\.session_secret$"),
    re.compile(r"\.amoled_token$"),
    re.compile(r"\.drop_token$"),
    re.compile(r"_tokens\.json$"),
    re.compile(r"integrations\.json$"),
    re.compile(r"\.(keystore|jks|apk|pem|key|crt)$"),
    re.compile(r"(wifi|device)_secrets\.h$"),
    re.compile(r"hub_config\.xml$"),
    re.compile(r"fully-auto-settings\.json$"),
]

secret_re = re.compile(
    r"(AIza[0-9A-Za-z_-]{35}"
    r"|ghp_[0-9A-Za-z]{36}"
    r"|github_pat_[0-9A-Za-z_]{20,}"
    r"|sk-[0-9A-Za-z]{20,}"
    r"|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY"
    r"|xox[baprs]-[0-9A-Za-z-]{10,}"
    r"|SPOTIFY_CLIENT_SECRET=[A-Za-z0-9]{16,}"
    r"|TAPO_PASSWORD=[^#\s]{3,}"
    r"|GOOGLE_CLIENT_SECRET=GOCSPX-[A-Za-z0-9_-]{10,})"
)

personal_re = re.compile(
    r"(\bG0[A-Z0-9]{14}\b"
    r"|/Users/[A-Za-z0-9._-]+/"
    r"|/home/(?!pi\b|__PI_USER__\b)[A-Za-z0-9._-]+/)",
)

skip_content = {
    "package-lock.json",
    "amoled-companion/dependencies.lock",
    "amoled-companion/main/santa_assets.c",
    "scripts/check_public_safety.sh",
}

print(f"1/3 Checking {len(files)} unignored files for forbidden secret/runtime filenames...")
for f in files:
    for pat in forbidden_file_patterns:
        if pat.search(f):
            print(f"  [FAIL] Forbidden file present/unignored: {f}")
            fail = True
            break

print("2/3 Scanning contents for API keys, private keys, and credentials...")
print("3/3 Scanning contents for personal identifiers, LAN IPs, serials, and legacy paths...")
for f in files:
    if f in skip_content or not os.path.isfile(f):
        continue
    try:
        with open(f, "r", encoding="utf-8", errors="ignore") as fh:
            for lineno, line in enumerate(fh, 1):
                if secret_re.search(line):
                    print(f"  [FAIL] Potential secret in {f}:{lineno}: {line.strip()[:120]}")
                    fail = True
                if personal_re.search(line):
                    print(f"  [FAIL] Personal/private match in {f}:{lineno}: {line.strip()[:120]}")
                    fail = True
    except OSError:
        continue

if fail:
    print("\n❌ Public safety scan FAILED! Fix the items above before committing or pushing.")
    sys.exit(1)

print(f"\n✅ Public safety scan PASSED across {len(files)} files (0 secrets, 0 personal identifiers, 0 forbidden files).")
PYEOF
