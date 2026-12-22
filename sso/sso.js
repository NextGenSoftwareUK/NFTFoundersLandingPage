// Sign In With OASIS Avatar on the Founders site. Client "founders" is registered in OASIS DNA (public, PKCE, no secret here).
import { OasisAvatarSSO, defineSigninButton } from './oasis-avatar-sso.js';
const SSO = { clientId: 'founders', redirectUri: location.origin + '/sso-callback.html', scope: 'openid profile email' };
const KEY = 'founders.avatar';
export function currentAvatar() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } }
export function signOut() { localStorage.removeItem(KEY); }
export async function complete() {
  const sso = new OasisAvatarSSO(SSO); if (!sso.isCallback()) throw new Error('This page finishes an OASIS sign-in. Start from the Founders site.');
  const s = await sso.handleCallback();
  localStorage.setItem(KEY, JSON.stringify({ id: s.avatar.sub, name: s.avatar.name || s.avatar.preferred_username || 'OASIS avatar' }));
  sso.signOut();   // the Founders site keeps only the avatar's name, never the token
}
export function mount(slot) {
  const who = currentAvatar();
  if (who) { slot.textContent = ''; const a = document.createElement('span'); a.textContent = 'Signed in as ' + who.name + ' · '; const o = document.createElement('a'); o.href = '#'; o.textContent = 'Sign out'; o.onclick = e => { e.preventDefault(); signOut(); mount(slot); }; slot.append(a, o); return; }
  defineSigninButton(); const b = document.createElement('oasis-signin-button'); b.setAttribute('client-id', SSO.clientId); b.setAttribute('redirect-uri', SSO.redirectUri); b.setAttribute('scope', SSO.scope); b.setAttribute('size', 'small'); b.setAttribute('variant', 'outline'); b.id = 'oasisSso'; slot.replaceChildren(b);
}
