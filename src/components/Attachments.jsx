import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Paperclip, FileText, Image as ImageIcon, Download, Share2, Trash2, Loader2 } from 'lucide-react';
import { Dialog } from './Dialog';
import { addFile, getFile, removeFile, fmtSize } from '../lib/files';

const ACCEPT = 'application/pdf,image/*,.pkpass';

/** 訂票卡片上的附件列：已上傳的檔案＋「加入票券」 */
export default function Attachments({ item }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const files = item.files || [];

  async function onPick(e) {
    const picked = [...(e.target.files || [])];
    e.target.value = '';
    if (!picked.length) return;
    setBusy(true);
    setError('');
    try {
      for (const f of picked) await addFile(item.id, f);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="att" onClick={(e) => e.stopPropagation()}>
      {files.map((f) => (
        <button key={f.id} className="att-file" onClick={() => setOpen(f)} title={f.name}>
          {f.mime.startsWith('image/') ? <ImageIcon size={13} /> : <FileText size={13} />}
          <span className="att-name">{f.name}</span>
        </button>
      ))}
      <button className="att-add" onClick={() => input.current?.click()} disabled={busy} aria-label="加入票券檔案">
        {busy ? <Loader2 size={13} className="spin" /> : <Paperclip size={13} />}
        {busy ? '上傳中…' : files.length ? '再加一個' : '加入票券／車票檔案'}
      </button>
      <input ref={input} type="file" accept={ACCEPT} multiple hidden onChange={onPick} />
      {error && <div className="xs att-err">{error}</div>}
      {open && createPortal(<FileViewer item={item} meta={open} onClose={() => setOpen(null)} />, document.body)}
    </div>
  );
}

function FileViewer({ item, meta, onClose }) {
  const [url, setUrl] = useState(null);
  const [blob, setBlob] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let u = null;
    let alive = true;
    getFile(meta)
      .then((b) => {
        if (!alive) return;
        u = URL.createObjectURL(b);
        setBlob(b);
        setUrl(u);
      })
      .catch((e) => alive && setError(e.message || String(e)));
    return () => {
      alive = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [meta]);

  const file = blob && new File([blob], meta.name, { type: meta.mime });
  const canShare = file && navigator.canShare?.({ files: [file] });
  const isImg = meta.mime.startsWith('image/');
  const isPdf = meta.mime === 'application/pdf';

  function onDelete() {
    if (!window.confirm(`刪除「${meta.name}」？`)) return;
    if (removeFile(item.id, meta)) onClose();
  }

  return (
    <Dialog
      title={meta.name}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost danger sm" onClick={onDelete}>
            <Trash2 size={14} />
            刪除
          </button>
          <div className="grow" />
          {canShare && (
            <button className="btn sm" onClick={() => navigator.share({ files: [file], title: meta.name }).catch(() => {})}>
              <Share2 size={14} />
              分享／存到檔案
            </button>
          )}
          {url && (
            <a className="btn primary sm" href={url} download={meta.name} target="_blank" rel="noreferrer">
              <Download size={14} />
              {isPdf ? '開啟' : '下載'}
            </a>
          )}
        </>
      }
    >
      <div className="xs faint" style={{ marginBottom: 10 }}>
        {item.title}・{fmtSize(meta.size)}
      </div>
      {error && <div className="empty">{error}</div>}
      {!error && !url && <div className="empty">讀取中…</div>}
      {url && isImg && <img className="att-preview" src={url} alt={meta.name} />}
      {url && isPdf && <iframe className="att-preview pdf" src={url} title={meta.name} />}
      {url && !isImg && !isPdf && <div className="empty">這種檔案無法預覽，請用下方按鈕開啟。</div>}
    </Dialog>
  );
}
