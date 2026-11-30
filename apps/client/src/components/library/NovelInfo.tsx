import { Fragment, useState, type FormEvent } from "react";
import { Info, Pencil } from "lucide-react";
import { NARRATIVE_POVS, NOVEL_GENRES, type NovelCreationParamsPatch, type NovelDetail, type NovelListItem } from "@novel/shared";

const conflictFields = [
  ["origin", "冲突由来"],
  ["impact", "对角色的影响"],
  ["idealResolution", "理想的解决结果"],
] as const;

type Novel = NovelDetail["novel"];
type OnSaved = (novel: NovelListItem, patch: NovelCreationParamsPatch) => void;

function toForm(novel: Novel) {
  return {
    genre: novel.genre ?? "",
    narrativePov: novel.narrativePov ?? "",
    audience: novel.audience?.join("\n") ?? "",
    origin: novel.coreConflict?.origin ?? "",
    impact: novel.coreConflict?.impact ?? "",
    idealResolution: novel.coreConflict?.idealResolution ?? "",
  };
}

function NovelInfoForm({ novel, onSaved, onClose }: { novel: Novel; onSaved: OnSaved; onClose: () => void }) {
  const [initial] = useState(() => toForm(novel));
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setField = (field: keyof typeof form, value: string): void => {
    setForm((previous) => ({ ...previous, [field]: value }));
  };

  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const patch: NovelCreationParamsPatch = {};
    for (const field of ["genre", "narrativePov"] as const) {
      if (form[field] !== initial[field]) patch[field] = form[field].trim() || null;
    }
    if (form.audience !== initial.audience) {
      patch.audience = form.audience.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
    if (conflictFields.some(([field]) => form[field] !== initial[field])) {
      const { origin, impact, idealResolution } = {
        origin: form.origin.trim(),
        impact: form.impact.trim(),
        idealResolution: form.idealResolution.trim(),
      };
      if ((origin || impact || idealResolution) && !(origin && impact && idealResolution)) {
        setError("请填完核心冲突的三项内容，或全部留空以清除核心冲突。");
        return;
      }
      patch.coreConflict = origin ? { origin, impact, idealResolution } : null;
    }
    if (!Object.keys(patch).length) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await window.agent.setNovelCreationParams(novel.id, patch);
      onSaved(updated, patch);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSaving(false);
    }
  };

  return (
    <form className="character-form" aria-label="编辑小说信息" onSubmit={(event) => void save(event)}>
      <h3>编辑小说信息</h3>
      <div className="form-fields">
        <div className="field">
          <label htmlFor="novel-info-genre">小说类型</label>
          <input id="novel-info-genre" list="novel-genre-options" value={form.genre} autoFocus
            disabled={saving} onChange={(event) => setField("genre", event.target.value)} />
          <datalist id="novel-genre-options">{NOVEL_GENRES.map((value) => <option key={value} value={value} />)}</datalist>
        </div>
        <div className="field">
          <label htmlFor="novel-info-pov">叙事视角</label>
          <input id="novel-info-pov" list="novel-pov-options" value={form.narrativePov}
            disabled={saving} onChange={(event) => setField("narrativePov", event.target.value)} />
          <datalist id="novel-pov-options">{NARRATIVE_POVS.map((value) => <option key={value} value={value} />)}</datalist>
        </div>
        <div className="field">
          <label htmlFor="novel-info-audience">目标受众</label>
          <textarea id="novel-info-audience" aria-describedby="novel-info-audience-hint" rows={4} value={form.audience}
            disabled={saving} onChange={(event) => setField("audience", event.target.value)} />
          <p className="settings-hint" id="novel-info-audience-hint">每行填写一项受众或补充说明。</p>
        </div>
        <fieldset className="novel-info-conflict form-fields">
          <legend>核心冲突</legend>
          {conflictFields.map(([field, label]) => (
            <div className="field" key={field}>
              <label htmlFor={`novel-info-${field}`}>{label}</label>
              <textarea id={`novel-info-${field}`} rows={3} value={form[field]}
                disabled={saving} onChange={(event) => setField(field, event.target.value)} />
            </div>
          ))}
        </fieldset>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" disabled={saving} onClick={onClose}>取消</button>
        <button type="submit" className="primary" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
      </div>
    </form>
  );
}

export function NovelInfo({ novel, onSaved }: { novel: Novel; onSaved: OnSaved }) {
  const [editing, setEditing] = useState(false);
  if (editing) return <NovelInfoForm novel={novel} onSaved={onSaved} onClose={() => setEditing(false)} />;

  return (
    <section className="viewcard" aria-label="小说信息">
      <div className="profile-card-heading novel-info-heading">
        <span className="profile-icon"><Info size={17} aria-hidden /></span>
        <h3>小说信息</h3>
        <button onClick={() => setEditing(true)}><Pencil className="ic" aria-hidden />编辑</button>
      </div>
      <dl>
        <dt>小说类型</dt><dd>{novel.genre ?? "未填写"}</dd>
        <dt>叙事视角</dt><dd>{novel.narrativePov ?? "未填写"}</dd>
        <dt>目标受众</dt><dd>{novel.audience?.join("\n") || "未填写"}</dd>
      </dl>
      <div className="novel-info-conflict">
        <h3>核心冲突</h3>
        {novel.coreConflict ? (
          <dl>
            {conflictFields.map(([field, label]) => (
              <Fragment key={field}><dt>{label}</dt><dd>{novel.coreConflict?.[field]}</dd></Fragment>
            ))}
          </dl>
        ) : <p className="settings-hint">未填写</p>}
      </div>
    </section>
  );
}
