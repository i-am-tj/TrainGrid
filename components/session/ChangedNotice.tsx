/**
 * Shown when an edit form was sent on an old version of its session: the
 * session changed in another tab or on another device after the form was
 * opened, so nothing was saved over it (REC-07). The form below now shows the
 * session as it is.
 */
export function ChangedNotice() {
  return (
    <p
      role="alert"
      data-testid="session-changed"
      className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-900"
    >
      This session was changed in another tab or on another device after you opened this form, so your
      changes weren’t saved. It’s shown below as it is now: make your changes again and save.
    </p>
  );
}
