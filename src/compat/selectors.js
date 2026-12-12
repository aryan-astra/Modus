import { conversationId } from '../context-data.js';

export const sidebarLandmark = 'aside, nav, [role="navigation"], [role="complementary"], [data-desktop-sidebar], [data-sidebar], [id*="sidebar" i], [data-testid*="sidebar" i], [aria-label="Chat history" i]';
const conversationBody = 'main, [role="main"], [data-message-author-role], [data-message-role], dialog, [role="dialog"], [role="alertdialog"], [role="menu"]';
const hiddenSidebar = '[hidden], [inert], [aria-hidden="true"]';

export function sidebarChatLinks(root) {
  if (!root) return [];
  const origin = root.ownerDocument.location.origin;
  return [...root.querySelectorAll('a[href*="/c/"], a[href*="/uc/"]')].filter(link => {
    if (link.closest(conversationBody) || link.closest(hiddenSidebar)) return false;
    return link.origin === origin && conversationId(link.pathname);
  });
}

// Walk each sidebar and its shared shell once. Never promote a chat, dialog
// or the whole page to a sidebar just because it contains a matching link.
function* sidebarRegions(root) {
  const examined = new Set();
  for (const region of root.querySelectorAll(sidebarLandmark + ', [data-testid="create-new-chat-button"], [data-octane-navigation-item="new_chat"]')) {
    if (region.closest(conversationBody) || region.closest(hiddenSidebar)) continue;
    if (region.checkVisibility?.({ visibilityProperty: true }) === false &&
        region.ownerDocument.defaultView.getComputedStyle(region).display !== 'contents') continue;
    for (let owner = region; owner && owner !== root.body && owner !== root; owner = owner.parentElement) {
      if (examined.has(owner) || owner.querySelector('main, [role="main"]')) break;
      examined.add(owner);
      if (!owner.matches('a, button')) yield owner;
    }
  }
}

export function findSidebarRoot(root = document) {
  let fallback;
  for (const region of sidebarRegions(root)) {
    const hasNewChat = region.querySelector('a[href="/"], [data-testid="create-new-chat-button"], [data-octane-navigation-item="new_chat"]');
    if (hasNewChat && region.querySelector('a[href]:not([href="/"]), [data-octane-navigation-item]:not([data-octane-navigation-item="new_chat"])')) {
      return region;
    }
    if (hasNewChat || region.matches('[data-desktop-sidebar], [aria-label="Sidebar" i], [data-sidebar]')) fallback = region;
    else fallback ??= region;
  }
  return fallback ?? null;
}

export function findHistorySidebar(root = document) {
  let best = null;
  let bestCount = 0;
  for (const owner of sidebarRegions(root)) {
    const count = sidebarChatLinks(owner).length;
    if (count > bestCount || (count > 0 && count === bestCount && best.contains(owner))) {
      best = owner;
      bestCount = count;
    }
  }
  return best;
}
