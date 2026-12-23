// Only an explicitly configured release build may initialize a remote client.
const production = ['wishclaw.vercel.app', 'magicconshopping.vercel.app'].includes(location.hostname) && location.protocol === 'https:';
const projectUrl = production ? 'https://upscvtjtksacfnwknehi.supabase.co' : '';
// Public browser key from the existing app. Authorization is enforced by RLS.
const publishableKey = production ? 'sb_publishable_5i23AiICA5WL6NMHBo1U3g_EGNJ2Qw8' : '';
export async function backend() {
  if (projectUrl && publishableKey) {
    // A single pinned bundle lets the service worker cache the full auth client.
    await new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.crossOrigin='anonymous';
      script.src='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/dist/umd/supabase.js';
      script.onload=resolve;
      script.onerror=reject;
      document.head.append(script);
    });
    const {createClient}=window.supabase;
    return createClient(projectUrl, publishableKey);
  }
  document.getElementById('demo').hidden = false;
  return (await import('./demo.js')).demo();
}
