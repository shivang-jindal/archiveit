# Security Policy

## Supported versions

Only the latest commit on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Report privately through GitHub Security Advisories:

https://github.com/shivang-jindal/archiveit/security/advisories/new

Include the affected version or commit, a minimal reproduction (command and input file), and the impact. You can expect an acknowledgement within a few days and a fix or mitigation plan once the report is triaged.

## What not to post in a public issue

- A working exploit or proof-of-concept payload.
- Malicious sample files that trigger the bug.
- Tokens, paths or personal data from a real environment.

## Scope

archiveit is a local CLI that reads untrusted files. In scope: crashes or hangs on malformed input, path traversal when writing or extracting, unbounded memory use, and unsafe shell or file operations.