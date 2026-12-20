import { PREVIEW_STEMS, type PreviewStem } from "../lib/workspacePreview";

type OptionalStemSelectionProps = {
  pickedStems: readonly PreviewStem[];
  savedStems: readonly PreviewStem[];
  selectingStems: boolean;
  onToggle: (name: PreviewStem, checked: boolean) => void;
  onApply: () => void;
};

export function OptionalStemSelection({
  pickedStems, savedStems, selectingStems, onToggle, onApply,
}: OptionalStemSelectionProps) {
  return (
    <fieldset disabled={selectingStems} className="glass-panel">
      <legend>Optional stem separation</legend>
      <p>The original is ready. Choose only the tracks you want, or leave everything unchecked.</p>
      <div className="flex gap-2" style={{flexWrap:"wrap"}}>
        {PREVIEW_STEMS.map(name => <label key={name}>
          <input type="checkbox" checked={pickedStems.includes(name)} onChange={event => onToggle(name, event.target.checked)} /> {{vocals:"Vocals",drums:"Drums",bass:"Bass",other:"Other instruments"}[name]}
        </label>)}
      </div>
      <button type="button" className="btn-primary" onClick={onApply}
        disabled={pickedStems.length === savedStems.length && pickedStems.every(name => savedStems.includes(name))}>
        {selectingStems ? "Preparing selected tracks…" : "Apply track selection"}
      </button>
      {selectingStems && <p role="status">You can keep listening to the original while we prepare the selected tracks.</p>}
    </fieldset>
  );
}
