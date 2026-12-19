// Browser-only components are replaced at bundle time, before chunks are emitted.
export function ChangeLoginEmail() { return null }
export function DeleteAccountSection() { return null }
export function BrowserExperiments() { return null }
export function LanguageSetting() { return null }
export function ExternalSharingSetting() { return null }
export function ExternalSharingLink() { return null }
export function ExternalSharingPublisher() { return null }
export function ExternalSharingPage() { return null }
export function AppearanceSetting() { return null }
export function BirthdaysSetting() { return null }
export function NoteContactLinks(_props: { noteId: string; disabled: boolean }) { return null }
export function NoteContactLinkList(_props: { noteId: string; disabled: boolean }) { return null }
export function NoteContactPicker(_props: { noteId: string; restoreFocusTo: Pick<HTMLElement, 'focus'> | null; onClose: () => void }) { return null }
// Android shows no Link contacts item, so the note's menu never reads this; the shape is NoteContactLinkAction's.
export function useNoteContactLinkAction(_noteId: string, _disabled: boolean): { premium: boolean; permanentlyOff: boolean; disabled: boolean } {
  return { premium: false, permanentlyOff: true, disabled: true }
}
