// Only an explicitly configured release build may initialize a remote client.
const projectUrl = '';
const publishableKey = '';
export async function backend() {
  if (projectUrl && publishableKey) {
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    return createClient(projectUrl, publishableKey);
  }
  document.getElementById('demo').hidden = false;
  return (await import('./demo.js')).demo();
}
