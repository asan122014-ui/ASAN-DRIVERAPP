# ASAN encrypted on-demand backup
The live ASAN app still uses MongoDB. This utility reads only the `asan_rides` and `test` databases over MongoDB TLS, with a fresh read-only user restricted to the approved cluster. Never use the live app login. It does not change database records, create an online backup, send email, or deploy the app. Run it from a computer and a non-synced private output folder the owner has approved. Back up off-device by copying the **encrypted archive only** to ASAN-controlled private storage chosen by the owner; keep the recovery passphrase separately. It is not a replacement for database provider availability or automatic point-in-time disaster recovery.

## Capture and verify
1. Install locked dependencies using `npm ci --ignore-scripts`. Use a read-only Atlas login per run, scoped to the two databases and the one cluster, with expiry. For the first capture the owner must enter the passphrase in the local form, not in chat. The operator submits the separate temporary database credential after the owner form is complete. No secret is stored in files or printed.
2. Run `node capture-local.mjs <approved-cluster-host> <temporary-user> <approved-local-folder>`. Use only the two local one-time form URLs shown by that run. After it completes and verifies the file, remove the short-lived Atlas login.
3. The retained `.asanbk` is a versioned compressed data stream encrypted with AES-256-GCM and a scrypt-derived key. It includes raw BSON records, supported view and index metadata and per-collection content hashes. Unsupported collection types or changes during capture fail closed. The script verifies framing, BSON reconstruction, hashes and counts in memory before publishing the encrypted file. All collection documents are read within the same MongoDB snapshot session; collection metadata is checked before and after. It does not archive external files, MongoDB accounts or the cloud infrastructure configuration. Treat session and OTP material as sensitive, and never reactivate it from a restore.

## Independent verification and rehearsal
Use a secure Windows prompt to verify a retained file on a different computer that has this source and its locked dependencies. Do not type the passphrase as part of a command. For example:
```powershell
$secure = Read-Host 'Backup recovery passphrase' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) | node verify-backup.mjs 'C:\path\to\backup.asanbk'
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  $secure.Dispose()
}
```
This outputs only aggregate verification, not records. For an independent native restore rehearsal, use the fictional test with a trusted, already installed local MongoDB binary via `ASAN_TEST_MONGOD`, then `node --test archive.test.mjs`. It starts two loopback scratch servers and verifies a byte-for-byte data copy plus a sample index and view. Never restore a real archive over a running live instance; use a controlled offline target, restore operational data and indexes from the decoded records, and reissue sessions. There is no scheduler or credential saved for later runs.

## Memory-only recovery drill
With the known SHA-256 from the original retained archive, compare an off-device file by hashing its encrypted bytes; this needs no passphrase. For an independent data recovery drill, run `node restore-private-form.mjs <known-backup-path> <expected-sha256>` on the approved local Windows computer. The owner enters the existing passphrase in the private local form. The helper rejects unknown file contents, authenticates the archive before processing, restores the exact BSON and collection/index/view metadata into an isolated memory-only PostgreSQL archive, rereads the bytes and metadata from that database independently, and closes it. There is no remote database URL, server endpoint for SQL, or plaintext database file. It is not a native Mongo schema restore or a live Neon deployment. Only synthetic data is used by local automated tests.
