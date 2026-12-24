// The sync repo from a clone on disk instead of GitHub's API. GitHub gives all Actions of one repo 1,000 API
// calls an hour together; one look at every view of the journal takes hundreds (a call per price file), and the
// live bot starts its next run with the same allowance (2026-12-24: two number checks in an hour used it up).
// A clone costs none.
//
//   const sync = openClone(dir);        dir: a git folder with refs/remotes/origin/<branch>
//   sync.read('main', 'journal.json')   Buffer, or null when it is not there
//   sync.answer(url, headers)           for openLive({ answer }): what the API would say; null = not the sync repo
import { execFileSync } from 'node:child_process';

export function openClone(dir, repo) {
  const git = (...a) => { try { return execFileSync('git', ['-C', dir, ...a], { maxBuffer: 2 ** 30, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return null; } };
  if (!git('rev-parse', '--verify', 'refs/remotes/origin/main')) throw new Error('no clone of the sync repo in ' + dir);
  const read = (branch, file) => git('cat-file', 'blob', `refs/remotes/origin/${branch}:${file}`);
  const type = 'application/json; charset=utf-8', json = o => ({ status: 200, contentType: type, body: JSON.stringify(o) });
  const none = { status: 404, contentType: type, body: '{"message":"Not Found"}' };
  const blob = (sha, body, raw) => raw ? { status: 200, contentType: type, body } : json({ sha, size: body.length, encoding: 'base64', content: body.toString('base64') });
  const answer = (url, headers = {}) => {
    const at = `/repos/${repo}/`;
    if (url.host !== 'api.github.com' || !url.pathname.toLowerCase().startsWith(at.toLowerCase())) return null;
    const p = decodeURIComponent(url.pathname.slice(at.length)), raw = /raw/.test(headers.accept || headers.Accept || '');
    let m;
    if ((m = p.match(/^git\/trees\/(.+)$/))) {
      const t = git('ls-tree', '-l', '-z', ...(url.searchParams.get('recursive') ? ['-r'] : []), 'refs/remotes/origin/' + m[1]);
      return t ? json({ sha: m[1], truncated: false, tree: t.toString().split('\0').filter(Boolean).map(x => { const [meta, path] = x.split('\t'), [mode, type, sha, size] = meta.split(/\s+/); return { path, mode, type, sha, size: +size || 0 }; }) }) : none;
    }
    if ((m = p.match(/^git\/blobs\/([0-9a-f]{40})$/))) { const b = git('cat-file', 'blob', m[1]); return b ? blob(m[1], b, raw) : none; }
    if ((m = p.match(/^contents\/(.+)$/))) {
      if (/^[0-9a-f]{40}$/.test(url.searchParams.get('ref') || '')) return null;   // an old version: GitHub has it
      const ref = `refs/remotes/origin/${url.searchParams.get('ref') || 'main'}:${m[1]}`, b = git('cat-file', 'blob', ref);
      return b ? blob(git('rev-parse', ref).toString().trim(), b, raw) : none;
    }
    return null;
  };
  return { read, answer };
}
