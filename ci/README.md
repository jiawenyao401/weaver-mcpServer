# Independent Linux checks

Connect the repository to a Linux x64 executor with Node 24.19.0. Run the checks on the exact head SHA of each PR to main and retain the report directory outside the checkout. The job requires loopback networking for synthetic OA and MCP tests. Provide the approved npm registry or dependency cache for installation.

```sh
ci/check.sh /absolute/new/private-evidence-directory
```

Use the check result and an independent review covering the same commit for main integration. The test endpoint uses synthetic OA. The local DeepSeek Harness acceptance consumes the verified service and OA CLI artifacts and records their compatible SHAs and SHA-256 digests.
