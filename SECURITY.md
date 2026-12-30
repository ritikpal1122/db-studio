# Security

Please don't open a public issue for a security problem. Use **Report a vulnerability** on the Security tab of this repository instead.

These matter most:

- A way for Claude to change data, or to see a connection that is Off
- A way to change data on a connection marked Prod
- A password that ends up in a file, a log, an error or anything sent to Claude
- An SSH host key that changed and was accepted

Only the newest version gets fixes. The passwords in `demo` and `test-db` are meant to be public. They belong to throwaway databases that only your own computer can reach.
