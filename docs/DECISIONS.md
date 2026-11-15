# Decisions

1. **Sockets live in the Electron main process.** No Origin header passes the server origin check; renderer gets a narrow contextBridge API only.
2. **Never store the account password.** Sign in once, mint a revocable login token (30-day expiry), keep only that in the OS keychain via Electron safeStorage. If safeStorage is unavailable we store nothing.
3. **Trust on first use for self-signed certs**, pinned by SHA-384 fingerprint, enforced on every later connect.
4. **Test against a throwaway MeshCentral instance**, never the real server or its admin account.
