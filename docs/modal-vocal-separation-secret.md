# Modal vocal-separation credentials

The `separate-vocals` Supabase Edge Function authenticates to Modal Web
Endpoints using a workspace **Proxy Token**. Store the two values as separate
Supabase Edge Function secrets:

- `MODAL_TOKEN_ID`: Proxy Token ID (starts with `wk-`)
- `MODAL_TOKEN_SECRET`: Proxy Token secret (starts with `ws-`)

Do not use a regular Modal API token (`ak-` / `as-`) here. Do not commit
either credential, put it in a Vite environment variable, or ship it to a
browser.

## Required rollout

1. Revoke any previously exposed Modal API token or credential.
2. In the Modal workspace, create a Proxy Token for the Supabase integration.
3. In the Supabase Dashboard for project `ukkicbsuyskkkluhpqrx`, open
   **Edge Functions → Secrets**.
4. Add or update `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` with the Proxy
   Token ID and secret, respectively.
5. Deploy the `separate-vocals` Edge Function after the corrected code is
   available in the deployment source.
6. Test a cache-miss song and verify the function can start a Modal job and
   store the resulting audio stems.

The function fails explicitly if either secret is missing. It sends the
credentials in Modal's `Modal-Key` and `Modal-Secret` request headers.
Never restore an embedded credential or use an API-token header as fallback.
