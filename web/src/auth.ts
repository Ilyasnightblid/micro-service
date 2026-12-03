/**
 * Login with Keycloak: OpenID Connect Authorization Code flow with PKCE (client `shop-web`, public).
 * Keycloak is served at auth.<shop hostname>, the convention of docker-compose.yml, so the SPA needs no config.
 * Tokens are kept in sessionStorage (closed with the tab). The access token lives 5 minutes and is renewed
 * with the refresh token before API calls.
 */

import { UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';

export type Role = 'customer' | 'staff' | 'courier' | 'admin';

export interface Session {
  userId: string;
  username: string;
  /** Highest-privilege shop role, as the services compute it (display only: the services enforce access). */
  role: Role | null;
}

const ROLE_PRIORITY: Role[] = ['admin', 'staff', 'courier', 'customer'];

const issuer = `${location.protocol}//auth.${location.host}/realms/shop`;
const endpoints = `${issuer}/protocol/openid-connect`;

const manager = new UserManager({
  authority: issuer,
  // Keycloak's endpoints are known in advance, so "Log in" navigates to Keycloak at once instead of first
  // fetching its discovery document in the background (a fetch fails silently while the browser does not yet
  // trust the certificate of auth.<host>; a navigation shows the warning page instead).
  metadata: {
    issuer,
    authorization_endpoint: `${endpoints}/auth`,
    token_endpoint: `${endpoints}/token`,
    userinfo_endpoint: `${endpoints}/userinfo`,
    end_session_endpoint: `${endpoints}/logout`,
    jwks_uri: `${endpoints}/certs`,
  },
  client_id: 'shop-web',
  redirect_uri: `${location.origin}/`,
  post_logout_redirect_uri: `${location.origin}/`,
  response_type: 'code',
  scope: 'openid profile',
  userStore: new WebStorageStateStore({ store: window.sessionStorage }),
  automaticSilentRenew: false,
});

/** Payload of a JWT (no signature check: the services verify every token). */
function jwtPayload(token: string): { sub?: string; realm_access?: { roles?: string[] } } {
  const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function toSession(user: User): Session {
  const claims = jwtPayload(user.access_token);
  const roles = claims.realm_access?.roles ?? [];
  return {
    userId: claims.sub ?? '',
    username: String(user.profile.preferred_username ?? user.profile.sub),
    role: ROLE_PRIORITY.find((r) => roles.includes(r)) ?? null,
  };
}

/** Finish a login redirect if there is one, then return the current session (null when logged out). */
export async function initSession(): Promise<Session | null> {
  const params = new URLSearchParams(location.search);
  if (params.has('code') && params.has('state')) {
    try {
      await manager.signinRedirectCallback();
    } finally {
      history.replaceState(null, '', location.pathname);
    }
  }
  const user = await manager.getUser();
  if (!user) return null;
  if (user.expired && !(await renew())) return null;
  return toSession((await manager.getUser())!);
}

async function renew(): Promise<boolean> {
  try {
    await manager.signinSilent(); // refresh token grant
    return true;
  } catch {
    await manager.removeUser();
    return false;
  }
}

/** Access token for an API call, renewed when it expires within 30 s; null when logged out. */
export async function accessToken(): Promise<string | null> {
  let user = await manager.getUser();
  if (!user) return null;
  if ((user.expires_in ?? 0) < 30) {
    if (!(await renew())) return null;
    user = await manager.getUser();
  }
  return user?.access_token ?? null;
}

export const login = () => manager.signinRedirect();
/** Keycloak registration page (self-registered accounts are customers). */
export const register = () => manager.signinRedirect({ prompt: 'create' });
export const logout = () => manager.signoutRedirect();
