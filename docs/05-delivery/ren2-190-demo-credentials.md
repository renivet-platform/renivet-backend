# REN2-190 local demo authentication

Development-only credentials for the disposable demo database. The normal session, CSRF, permission and brand-isolation paths remain in force.

```powershell
$env:RENIVET_ALLOW_DEMO_AUTH='1'
$env:RENIVET_DEMO_DATABASE_URL='postgresql://renivet_ci:<local-password>@127.0.0.1:5432/renivet_demo'
$env:RENIVET_DEMO_PASSWORD='RenivetDemo!2026'
npm run demo:auth
```

The command refuses production, non-loopback, non-`renivet_ci` or non-disposable database names.

Accounts: `demo.customer01@renivet.local` (customer), `demo.superadmin@renivet.local` (super-admin), `demo.operations@renivet.local` (operations admin), and `demo.brand01@renivet.local` through `demo.brand08@renivet.local` (brand-scoped operators). Password: `RenivetDemo!2026`.
