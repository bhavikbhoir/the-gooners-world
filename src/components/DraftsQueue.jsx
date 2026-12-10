import React, { useState, useEffect, useCallback, useRef } from 'react';

const isDev = import.meta.env.DEV;
const BASE = isDev ? '/api/admin' : import.meta.env.VITE_API_BASE + '/admin';
const GW_KEY = import.meta.env.VITE_API_GW_KEY;

function authHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (!isDev && GW_KEY) headers['x-api-key'] = GW_KEY;
  const token = sessionStorage.getItem('tgw_admin_token');
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Try a real file download; fall back to opening the image if S3 CORS blocks fetch.
async function downloadImage(url, filename) {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(objUrl);
  } catch {
    window.open(url, '_blank', 'noopener');
  }
}

export default function DraftsQueue({ onUnauthorized }) {
  const [drafts, setDrafts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [edits, setEdits] = useState({});   // draftId -> { instagram, x }
  const [photos, setPhotos] = useState({}); // draftId -> { base64, mime, preview }
  const [busy, setBusy] = useState('');
  const [flash, setFlash] = useState({});
  const [copied, setCopied] = useState('');
  const [regen, setRegen] = useState({});    // draftId -> composited card previewUrl
  const [regenBusy, setRegenBusy] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await fetch(`${BASE}/drafts`, { headers: authHeaders() });
      // An expired admin token 401s every call. Without this the queue just
      // showed "Failed to load (401)" with no route back to the login form.
      if (res.status === 401) { onUnauthorized?.(); return; }
      if (!res.ok) throw new Error(`Failed to load (${res.status})`);
      const { drafts } = await res.json();
      setDrafts(drafts || []);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [onUnauthorized]);

  useEffect(() => { load(); }, [load]);

  // A render takes one to two minutes; re-list until none are in flight.
  // Bounded on purpose: a draft whose background job died used to sit at
  // 'rendering' forever and the queue polled it for as long as the tab was open.
  const POLL_LIMIT = 40; // ~10 minutes at 15s
  const polls = useRef(0);
  useEffect(() => {
    if (!drafts.some((d) => d.videoStatus === 'rendering')) { polls.current = 0; return undefined; }
    if (polls.current >= POLL_LIMIT) return undefined;
    const id = setInterval(() => { polls.current += 1; load(); }, 15000);
    return () => clearInterval(id);
  }, [drafts, load]);

  // Merge over the saved copy: an edit to one field must not blank the other
  // (editing the Instagram caption alone left `x` undefined and crashed the page).
  const copyOf = (d) => ({ instagram: d.instagram || '', x: d.x || '', ...edits[d.draftId] });
  const setCopy = (id, field, value) =>
    setEdits((e) => ({ ...e, [id]: { ...(e[id] || {}), [field]: value } }));

  const onPhoto = async (id, file) => {
    if (!file) return;
    const base64 = await fileToBase64(file);
    setPhotos((p) => ({ ...p, [id]: { base64, mime: file.type, preview: URL.createObjectURL(file) } }));
    setRegen((r) => ({ ...r, [id]: null })); // stale composite until regenerated
  };

  // Re-composite the card over the attached photo (server-side) and preview it.
  const regenerate = async (d) => {
    const photo = photos[d.draftId];
    if (!photo) return;
    setRegenBusy(d.draftId);
    setFlash((f) => ({ ...f, [d.draftId]: '' }));
    try {
      const res = await post({ action: 'rerender', draftId: d.draftId, imageBase64: photo.base64 });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Regenerate failed');
      setRegen((r) => ({ ...r, [d.draftId]: json.previewUrl }));
    } catch (e) { setFlash((f) => ({ ...f, [d.draftId]: e.message })); }
    finally { setRegenBusy(''); }
  };

  const post = async (body) => {
    const res = await fetch(`${BASE}/drafts`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify(body),
    });
    if (res.status === 401) onUnauthorized?.();
    return res;
  };

  // Rendering happens on a background invocation, so the only way to see the
  // result is to re-read the draft. Poll while anything is still rendering.
  // `regenerate` also rewrites the Instagram and X captions so they agree with
  // the new video's verdict; `retryVideo` leaves the captions alone.
  const retryVideo = async (d, action = 'retryVideo') => {
    if (action === 'regenerate'
      && !window.confirm('Regenerate the video AND the Instagram/X captions? Any caption edits on this draft will be replaced.')) return;
    setBusy(d.draftId);
    setFlash((f) => ({ ...f, [d.draftId]: '' }));
    try {
      const res = await post({ action, draftId: d.draftId });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Retry failed');
      if (action === 'regenerate') {
        // Drop local edits so the new captions show once the job lands.
        setEdits((e) => { const { [d.draftId]: _, ...rest } = e; return rest; });
      }
      setDrafts((list) => list.map((x) =>
        x.draftId === d.draftId ? { ...x, videoStatus: 'rendering', videoError: null } : x));
    } catch (e) { setFlash((f) => ({ ...f, [d.draftId]: e.message })); }
    finally { setBusy(''); }
  };

  const copyText = (id, field, text) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(`${id}:${field}`);
      setTimeout(() => setCopied(''), 1500);
    });
  };

  // Persist any copy edits so the manual copy/paste matches what's saved.
  const saveEditsIfChanged = async (d) => {
    const c = copyOf(d);
    if (c.instagram !== d.instagram || c.x !== d.x) {
      await post({ action: 'edit', draftId: d.draftId, instagram: c.instagram, x: c.x });
    }
  };

  const publishInstagram = async (d) => {
    setBusy(d.draftId); setFlash((f) => ({ ...f, [d.draftId]: '' }));
    try {
      await saveEditsIfChanged(d);
      const photo = photos[d.draftId];
      // If already regenerated, the composite is saved — no need to re-send.
      const needsApply = photo && !regen[d.draftId];
      const res = await post({
        action: 'approve', draftId: d.draftId, platforms: ['instagram'],
        ...(needsApply ? { imageBase64: photo.base64, mimeType: photo.mime } : {}),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Publish failed');
      setDrafts((list) => list.filter((x) => x.draftId !== d.draftId));
    } catch (e) { setFlash((f) => ({ ...f, [d.draftId]: e.message })); }
    finally { setBusy(''); }
  };

  const markPosted = async (d) => {
    setBusy(d.draftId);
    try {
      await saveEditsIfChanged(d);
      await post({ action: 'markPosted', draftId: d.draftId });
      setDrafts((list) => list.filter((x) => x.draftId !== d.draftId));
    } catch (e) { setFlash((f) => ({ ...f, [d.draftId]: e.message })); }
    finally { setBusy(''); }
  };

  const reject = async (d) => {
    setBusy(d.draftId);
    try {
      await post({ action: 'reject', draftId: d.draftId });
      setDrafts((list) => list.filter((x) => x.draftId !== d.draftId));
    } catch (e) { setFlash((f) => ({ ...f, [d.draftId]: e.message })); }
    finally { setBusy(''); }
  };

  if (loading) return <div className="drafts drafts__empty">Loading drafts…</div>;
  if (error) return <div className="drafts drafts__empty">⚠ {error} <button className="drafts__link" onClick={load}>retry</button></div>;
  if (!drafts.length) return (
    <div className="drafts drafts__empty">
      <p>No drafts waiting. 🎉</p>
      <p className="drafts__hint">The autopilot generates a draft at full-time. Check back after the whistle.</p>
      <button className="drafts__link" onClick={load}>Refresh</button>
    </div>
  );

  return (
    <div className="drafts">
      <div className="drafts__top">
        <span>{drafts.length} draft{drafts.length > 1 ? 's' : ''} awaiting review</span>
        <button className="drafts__link" onClick={load}>Refresh</button>
      </div>

      {drafts.map((d) => {
        const c = copyOf(d);
        const photo = photos[d.draftId];
        const isBusy = busy === d.draftId;
        const regenUrl = regen[d.draftId];
        const imgUrl = regenUrl || photo?.preview || d.previewUrl;
        const isStatement = d.kind === 'statement';
        const title = isStatement
          ? [d.headline, d.subhead].filter(Boolean).join(' — ')
          : `${d.home} vs ${d.away} · ${d.competition}`;
        const badge = isStatement
          ? (d.tag || d.type || 'POST').toUpperCase()
          : 'FULL-TIME';
        const filename = (isStatement ? `${d.type}-${d.headline}` : `${d.type}-${d.home}-vs-${d.away}`)
          .toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.jpg';
        return (
          <div className="drafts__card" key={d.draftId}>
            <div className="drafts__badge-row">
              <span className={`drafts__type drafts__type--${isStatement ? 'statement' : d.type}`}>{badge}</span>
              <span className="drafts__fixture">{title}</span>
            </div>

            <div className="drafts__grid">
              <div className="drafts__image">
                <img src={imgUrl} alt="post card" />
                {d.needsPhoto && !photo && <span className="drafts__photo-nudge">Tip: add a real match photo for a stronger FT post</span>}
                {photo && !regenUrl && <span className="drafts__photo-nudge">Photo attached — click “Regenerate card” to build the final graphic.</span>}
                <div className="drafts__img-actions">
                  <label className="drafts__photo-btn">
                    {photo ? 'Change photo' : 'Attach match photo'}
                    <input type="file" accept="image/*" hidden onChange={(e) => onPhoto(d.draftId, e.target.files[0])} />
                  </label>
                  {photo && (
                    <button className="drafts__photo-btn" disabled={regenBusy === d.draftId} onClick={() => regenerate(d)}>
                      {regenBusy === d.draftId ? 'Regenerating…' : '↻ Regenerate card'}
                    </button>
                  )}
                  <button className="drafts__photo-btn" onClick={() => downloadImage(imgUrl, filename)}>⬇ Download image</button>
                </div>
              </div>

              {d.videoPreviewUrl && (
                <div className="drafts__video">
                  <video src={d.videoPreviewUrl} controls playsInline preload="metadata" />
                  <div className="drafts__video-meta">
                    <span>Reel / Short · {Math.round((d.videoDurationMs || 0) / 1000)}s</span>
                    {d.videoVoice && <span>· {d.videoVoice}</span>}
                    {d.videoRenderedAt && (
                      <span>· rendered {new Date(d.videoRenderedAt).toLocaleString('en-GB', {
                        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
                      })}</span>
                    )}
                  </div>
                  <div className="drafts__img-actions">
                    <button
                      className="drafts__photo-btn"
                      onClick={() => downloadImage(d.videoPreviewUrl, `${filename.replace(/\.jpg$/, '')}.mp4`)}
                    >⬇ Download video</button>
                    {d.coverPreviewUrl && (
                      <button
                        className="drafts__photo-btn"
                        onClick={() => downloadImage(d.coverPreviewUrl, `${filename.replace(/\.jpg$/, '')}-cover.jpg`)}
                      >⬇ Cover image</button>
                    )}
                    <button
                      className="drafts__photo-btn"
                      disabled={busy === d.draftId || d.videoStatus === 'rendering'}
                      onClick={() => retryVideo(d)}
                    >
                      {d.videoStatus === 'rendering' ? 'Re-rendering…' : '↻ Re-generate'}
                    </button>
                    <button
                      className="drafts__photo-btn"
                      disabled={busy === d.draftId || d.videoStatus === 'rendering'}
                      onClick={() => retryVideo(d, 'regenerate')}
                      title="Rebuild the video and the Instagram/X captions so every post says the same thing"
                    >
                      ↻ Regenerate all
                    </button>
                  </div>
                </div>
              )}
              {!d.videoPreviewUrl && (
                <div className="drafts__video drafts__video--empty">
                  {d.videoStatus === 'rendering'
                    ? <p className="drafts__video-meta">Rendering video… this takes a minute or two.</p>
                    : d.videoError
                      ? <p className="drafts__flash">Video failed: {d.videoError}</p>
                      : <p className="drafts__video-meta">No video for this draft.</p>}
                  <button
                    className="drafts__photo-btn"
                    disabled={busy === d.draftId || d.videoStatus === 'rendering'}
                    onClick={() => retryVideo(d)}
                  >
                    {d.videoStatus === 'rendering' ? 'Rendering…' : '↻ Retry video'}
                  </button>
                  <button
                    className="drafts__photo-btn"
                    disabled={busy === d.draftId || d.videoStatus === 'rendering'}
                    onClick={() => retryVideo(d, 'regenerate')}
                    title="Rebuild the video and the Instagram/X captions so every post says the same thing"
                  >
                    ↻ Regenerate all
                  </button>
                </div>
              )}

              <div className="drafts__copy">
                <label className="drafts__label">
                  Instagram caption
                  <button className="drafts__copybtn" onClick={() => copyText(d.draftId, 'instagram', c.instagram)}>
                    {copied === `${d.draftId}:instagram` ? '✓ Copied' : 'Copy'}
                  </button>
                </label>
                <textarea className="drafts__text" rows={5} value={c.instagram}
                  onChange={(e) => setCopy(d.draftId, 'instagram', e.target.value)} />

                <label className="drafts__label">
                  X post <span className="drafts__count">{c.x.length}/280</span>
                  <button className="drafts__copybtn" onClick={() => copyText(d.draftId, 'x', c.x)}>
                    {copied === `${d.draftId}:x` ? '✓ Copied' : 'Copy'}
                  </button>
                </label>
                <textarea className="drafts__text" rows={3} value={c.x}
                  onChange={(e) => setCopy(d.draftId, 'x', e.target.value)} />

                {d.videoPreviewUrl && (
                  <div className="drafts__video-copy">
                    <label className="drafts__label">
                      YouTube title
                      <button className="drafts__copybtn" onClick={() => copyText(d.draftId, 'ytTitle', d.youtubeTitle || '')}>
                        {copied === `${d.draftId}:ytTitle` ? '✓ Copied' : 'Copy'}
                      </button>
                    </label>
                    <p className="drafts__readonly">{d.youtubeTitle || '—'}</p>

                    <label className="drafts__label">
                      YouTube description
                      <button className="drafts__copybtn" onClick={() => copyText(d.draftId, 'ytDesc', d.youtubeDescription || '')}>
                        {copied === `${d.draftId}:ytDesc` ? '✓ Copied' : 'Copy'}
                      </button>
                    </label>
                    <p className="drafts__readonly">{d.youtubeDescription || '—'}</p>

                    <label className="drafts__label">
                      Reel caption
                      <button className="drafts__copybtn" onClick={() => copyText(d.draftId, 'reelCap', d.instagramReelCaption || '')}>
                        {copied === `${d.draftId}:reelCap` ? '✓ Copied' : 'Copy'}
                      </button>
                    </label>
                    <p className="drafts__readonly">{d.instagramReelCaption || '—'}</p>
                  </div>
                )}

                <p className="drafts__manual-hint">
                  Manual route: copy the text, download the image or video, post it, then <strong>Mark as posted</strong>.
                  X and YouTube are always manual; Instagram auto-publishes once its token is set up.
                </p>

                {flash[d.draftId] && <p className="drafts__flash">{flash[d.draftId]}</p>}

                <div className="drafts__actions">
                  <button className="drafts__approve" disabled={isBusy} onClick={() => publishInstagram(d)}>
                    {isBusy ? '…' : '📸 Publish to Instagram'}
                  </button>
                  <button className="drafts__mark" disabled={isBusy} onClick={() => markPosted(d)}>✓ Mark as posted</button>
                  <button className="drafts__reject" disabled={isBusy} onClick={() => reject(d)}>Reject</button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
