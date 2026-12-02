import { formatTimeLeft } from "@agenteschat/client/lib/actions";
import { useNow } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";

/**
 * "Send again" under a code that went out, counting down to when another may. Mount it with `key={resendAt}`: a new
 * code is a new countdown, read from the clock as it mounts.
 */
export function ResendCodeButton({
  resendAt,
  pending,
  onResend,
}: {
  /** When another code may be asked for (ms). */
  resendAt: number;
  pending: boolean;
  onResend: () => void;
}) {
  const { t } = useTranslation();
  // A repaint every second while the countdown runs.
  const now = useNow((at) => (resendAt > at ? 1000 : false));
  const left = Math.max(0, resendAt - now);
  return (
    <button type="button" className="ac-link ac-link--muted small" disabled={left > 0 || pending} onClick={onResend}>
      {left > 0 ? t("proof.resendIn", { time: formatTimeLeft(left) }) : t("proof.resend")}
    </button>
  );
}
