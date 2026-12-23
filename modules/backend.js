// Only an explicitly configured release build may initialize a remote client.
const production = ['wishclaw.vercel.app', 'magicconshopping.vercel.app'].includes(location.hostname) && location.protocol === 'https:';
const projectUrl = production ? 'https://upscvtjtksacfnwknehi.supabase.co' : '';
// Public browser key from the existing app. Authorization is enforced by RLS.
const publishableKey = production ? 'sb_publishable_5i23AiICA5WL6NMHBo1U3g_EGNJ2Qw8' : '';
export async function backend() {
  if (projectUrl && publishableKey) {
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    return createClient(projectUrl, publishableKey);
  }
  document.getElementById('demo').hidden = false;
  return (await import('./demo.js')).demo();
}
