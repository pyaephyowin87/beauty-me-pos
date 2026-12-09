/**
 * Voucher Source (Pyae, 2026-12-09): WHERE the order came from —
 * Channel Counter (ကောင်တာ, the default) / Website / Messenger, and
 * when Messenger is chosen, the Page it came through (BeBreeze /
 * P.Calm / ANUA / Kundal / Beauty & Me — list editable in Settings).
 * Staff used to write the Page in a note on every Messenger voucher;
 * this picker replaces that typing, and when the website / Messenger
 * bot connection comes it fills the same two fields automatically.
 * Legacy vouchers carry channel "" and show "—".
 */

export type SourceChannel = "" | "counter" | "website" | "messenger";

export const SOURCE_CHANNELS: { value: Exclude<SourceChannel, "">; label: string }[] = [
  { value: "counter", label: "Counter (ကောင်တာ)" },
  { value: "website", label: "Website" },
  { value: "messenger", label: "Messenger" },
];

/** Full label: "Counter" / "Website" / "Messenger — BeBreeze" / "—". */
export function sourceLabel(channel: string, page: string): string {
  if (channel === "counter") return "Counter";
  if (channel === "website") return "Website";
  if (channel === "messenger") return page ? `Messenger — ${page}` : "Messenger";
  return "—";
}

/** Short tag for the Sales table: the Page name itself for Messenger. */
export function sourceTagLabel(channel: string, page: string): string {
  if (channel === "messenger") return page || "Messenger";
  return sourceLabel(channel, page);
}

const inputCls =
  "w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2 text-[var(--text)]";
const labelCls = "text-xs font-semibold text-[var(--dim)]";

/**
 * Source picker shared by the Sell screen and voucher edit. The Page
 * dropdown only appears for Messenger, and starts unpicked ("Page
 * ရွေးပါ") so staff consciously choose — a wrong default Page would
 * silently mis-tag the voucher. `allowUnset` (voucher edit of a
 * legacy voucher) adds the "—" option so saving an unrelated edit
 * never invents a Source the voucher didn't have; a stored Page that
 * Settings later renamed/removed still shows as its own option.
 */
export function SourceFields({
  pages,
  channel,
  page,
  onChannelChange,
  onPageChange,
  idPrefix,
  allowUnset = false,
}: {
  pages: string[];
  channel: SourceChannel;
  page: string;
  onChannelChange: (channel: SourceChannel) => void;
  onPageChange: (page: string) => void;
  idPrefix: string;
  allowUnset?: boolean;
}) {
  const pageOptions =
    page && !pages.includes(page) ? [page, ...pages] : pages;
  return (
    <div>
      <p className="text-sm font-bold text-[var(--text)]">
        Source{" "}
        <span className="text-xs font-semibold text-[var(--dim)]">
          (ဘယ်က လာဝယ်တာလဲ)
        </span>
      </p>
      <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
        <label className={labelCls} htmlFor={`${idPrefix}-source-channel`}>
          Channel
          <select
            id={`${idPrefix}-source-channel`}
            value={channel}
            onChange={(e) => onChannelChange(e.target.value as SourceChannel)}
            aria-label="Source Channel ရွေးရန်"
            className={`mt-0.5 ${inputCls}`}
          >
            {allowUnset && <option value="">— (မသတ်မှတ်ရသေး)</option>}
            {SOURCE_CHANNELS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        {channel === "messenger" && (
          <label className={labelCls} htmlFor={`${idPrefix}-source-page`}>
            Page
            <select
              id={`${idPrefix}-source-page`}
              value={page}
              onChange={(e) => onPageChange(e.target.value)}
              aria-label="Messenger Page ရွေးရန်"
              className={`mt-0.5 ${inputCls}`}
            >
              <option value="">Page ရွေးပါ…</option>
              {pageOptions.map((pg) => (
                <option key={pg} value={pg}>
                  {pg}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  );
}
