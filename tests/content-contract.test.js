import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/content.js', import.meta.url), 'utf8');

describe('content script integration contract', () => {
  it('wires the message stream and vault observers', () => {
    assert.match(source, /function _setupSendInterceptor\(/);
    assert.match(source, /function _setupDecryptObserver\(/);
    assert.match(source, /_setupSendInterceptor\(\)/);
  });

  it('keeps model and compact controls in extension-owned UI', () => {
    assert.match(source, /cgpt-ui-layer/);
    assert.match(source, /data-cgpt-compact/);
    assert.doesNotMatch(source, /btn\.parentElement\.insertBefore\(b/);
    assert.doesNotMatch(source, /newChatA\.insertAdjacentElement/);
    assert.doesNotMatch(source, /navEl\.insertBefore\(hdr/);
  });

  it('waits for the ChatGPT UI before injecting DOM', () => {
    assert.match(source, /_uiReady/);
    assert.match(source, /requestIdleCallback/);
  });

  it('uses the AES vault helpers instead of only importing them', () => {
    assert.match(source, /await encrypt\(/);
    assert.match(source, /await decrypt\(/);
  });

  it('reconciles temporary conversation IDs and captures locked transcripts', () => {
    assert.match(source, /ID_ALIAS_KEY/);
    assert.match(source, /_trackPathAlias/);
    assert.match(source, /attributeFilter: \['href', 'data-cgpt-id'\]/);
    assert.match(source, /await _scanVaultMessages\(activeChatId\)/);
  });

  it('keeps API-backed model/context details in the sidebar', () => {
    assert.match(source, /buildContextSnapshot/);
    assert.match(source, /cgpt-sidebar-panel/);
    assert.match(source, /cgpt-top-inspector/);
    assert.match(source, /cgpt-sidebar-spacer/);
    assert.match(source, /margin-top/);
    assert.match(source, /_apiModels/);
    assert.match(source, /_apiAccount/);
    assert.match(source, /total not reported/);
    assert.doesNotMatch(source, /const CTX_WINS/);
    assert.doesNotMatch(source, /function _getCtxWindow/);
  });
});
