# Modal vocal-separation credential

The `separate-vocals` Edge Function reads its Modal credential from the
Supabase Edge Function secret named `MODAL_API_KEY`. Never commit this value
to the repository, put it in a Vite environment variable, or ship it to a
browser.

## Required rollout

1. Revoke/rotate the Modal API key that was previously embedded in source
   (it is considered exposed, including through repository history).
2. In the Supabase Dashboard, open the `ukkicbsuyskkkluhpqrx` project,
   then **Edge Functions → Secrets**.
3. Add or update `MODAL_API_KEY` with the newly generated Modal key.
4. Deploy the `separate-vocals` Edge Function after the secret is saved.
5. Test a cache-miss song and verify the function can start a Modal job and
   store both audio stems.

The function fails explicitly when the secret is absent. Do not restore the
old hardcoded value as a fallback.
