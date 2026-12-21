import test from 'node:test';
import assert from 'node:assert/strict';
import { songActions, songLinkProps } from '../components/songActions.js';
import { parseHashRoute, buildRouteHash, metadataPath, createHashNavigation } from './useHashRoute.js';

for (const [path, view] of Object.entries({ home: 'home', explore: 'explore', library: 'library', ready: 'library', duplicates: 'duplicates', downloads: 'downloads', galaxy: 'constellation' })) {
  test(`restores ${path}`, () => assert.equal(parseHashRoute(`#/${path}`).view, view));
}
test('playlist and metadata routes decode each segment', () => {
  assert.equal(parseHashRoute('#/library/playlist/a%2Fb').playlistKey, 'a/b');
  assert.deepEqual(parseHashRoute('#/artist/AC%2FDC').filter, { type: 'artist', name: 'AC/DC' });
  assert.deepEqual(parseHashRoute('#/album/AC%2FDC/Back%20in%20Black').filter, { type: 'album', artist: 'AC/DC', name: 'Back in Black' });
  assert.deepEqual(parseHashRoute('#/genre/R%26B').filter, { type: 'genre', name: 'R&B' });
  assert.equal(metadataPath('artist', { artist: 'AC/DC' }), '/artist/AC%2FDC');
});
test('invalid routes and malformed escapes are safe', () => {
  assert.equal(parseHashRoute('#/unknown').view, 'home');
  assert.equal(parseHashRoute('#/album/only-one').view, 'home');
  assert.doesNotThrow(() => parseHashRoute('#/artist/%oops'));
});
test('new routes never carry the test token, and a token-only fragment still parses', () => {
  const hash = buildRouteHash('/galaxy', new URLSearchParams({ 'test-token': 'sample' }), '#test-token=sample%2Btoken');
  assert.equal(hash, '#/galaxy');
  assert.equal(parseHashRoute('#test-token=sample').view, 'home');
});
function fakeBrowser(hash = '#/home') {
  const entries = [{ hash, state: null }];
  let index = 0;
  const browser = { location: { hash, pathname: '/sisic-music/' }, dispatchEvent() {} };
  const sync = () => { browser.location.hash = entries[index].hash; browser.history.state = entries[index].state; };
  browser.history = {
    state: null,
    pushState(state, _, next) { entries.splice(++index); entries.push({ hash: next, state }); sync(); },
    replaceState(state, _, next) { entries[index] = { hash: next, state }; sync(); },
    back() { if (index) index--; sync(); },
    forward() { if (index < entries.length - 1) index++; sync(); },
  };
  return browser;
}
test('Back, Forward, reload and closing the top overlay preserve the screen', () => {
  const browser = fakeBrowser();
  const nav = createHashNavigation(browser);
  nav.navigate('/artist/Bj%C3%B6rk');
  nav.openPanel('queue');
  nav.openPanel('info', { song: 'track-key' });
  assert.deepEqual(parseHashRoute(browser.location.hash).panels, ['queue', 'info']);
  nav.closePanel('info');
  assert.equal(parseHashRoute(browser.location.hash).panel, 'queue');
  browser.history.forward();
  assert.equal(parseHashRoute(browser.location.hash).params.get('song'), 'track-key');
  browser.history.back();
  nav.closePanel('queue');
  assert.equal(parseHashRoute(browser.location.hash).filter.name, 'Björk');
  assert.equal(browser.location.pathname, '/sisic-music/');
});
test('closing a directly linked modal stays in the app', () => {
  const browser = fakeBrowser('#/ready?panel=storage');
  createHashNavigation(browser).closePanel('storage');
  assert.equal(browser.location.hash, '#/ready');
});

test('all required modal deep links restore their screen', () => {
  for (const panel of ['taste', 'eq', 'storage', 'queue', 'info']) {
    const route = parseHashRoute(`#/library/playlist/my%2Fmix?panel=${panel}`);
    assert.equal(route.playlistKey, 'my/mix');
    assert.equal(route.panel, panel);
  }
});
test('auth stripping the token preserves a routed screen and overlays', () => {
  const hash = buildRouteHash('/album/Artist/Record', new URLSearchParams({ panel: 'eq' }), '#test-token=sample');
  const params = new URLSearchParams(hash.slice(1));
  params.delete('test-token');
  const restored = parseHashRoute(`#${params}`);
  assert.equal(restored.filter.name, 'Record');
  assert.equal(restored.panel, 'eq');
});
test('song actions have one order and matching handlers across surfaces', () => {
  const song = { artist: 'Artist', album: 'Record' };
  const play = value => value;
  const actions = songActions(song, { onPlay: play }, true);
  assert.deepEqual(actions.map(action => action.label), ['Play', 'Play next', 'Add to queue', 'Add to playlist', 'Unlike', 'Similar songs', 'Song info', 'Go to artist', 'Go to album']);
  assert.equal(actions[0].action(song), song);
  assert.equal(actions[0].disabled, false);
  assert.equal(actions[1].disabled, true);
  assert.equal(songLinkProps('album', song).href, '#/album/Artist/Record');
});
test('closing overlays never consumes history for a different view', () => {
  const browser = fakeBrowser('#/explore');
  const nav = createHashNavigation(browser);
  nav.navigate('/ready', { params: new URLSearchParams({ panel: 'queue' }) });
  nav.closePanel('queue');
  assert.equal(browser.location.hash, '#/ready');
  browser.history.back();
  assert.equal(browser.location.hash, '#/explore');
});

test('library album and artist lists are their own routes', () => {
  assert.equal(parseHashRoute('#/library/albums').libraryTab, 'albums');
  assert.equal(parseHashRoute('#/library/artists').view, 'library');
  assert.equal(parseHashRoute('#/library').libraryTab, null);
  assert.equal(parseHashRoute('#/library/other').view, 'home');
});
