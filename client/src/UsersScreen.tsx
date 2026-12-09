import { Fragment, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
fmtDate,
ks,
type StockLocation,
} from "./lib";
import { useLocations } from "./locations";
import { useAuth } from "./auth";
import { DataTable, Td, Th } from "./DataTable";

const FIELDS = actionFields<typeof Actions>();

type StaffUser = ApiResponse<typeof api, "listUsers">["users"][number];
type Role = ApiResponse<typeof api, "listRoles">["roles"][number];
type PermSection = ApiResponse<typeof api, "listPermissionSections">["sections"][number];
type AuthUser = NonNullable<ApiResponse<typeof api, "verifyPin">["user"]>;

// ---------- drafts ----------

type UserDraft = {
  id?: number;
  name: string;
  phone: string;
  email: string;
  password: string;
  pin: string;
  roleId: number | "";
  accessLocations: StockLocation[];
  primaryLocation: StockLocation;
  allowLogin: boolean;
  isActive: boolean;
  basicSalary: string;
  joinDate: string;
  bankName: string;
  bankAccountName: string;
  bankAccountNumber: string;
  kbzpayPhone: string;
  cbpayPhone: string;
  ayapayPhone: string;
  hasPassword: boolean;
  hasPin: boolean;
};

const emptyUserDraft = (): UserDraft => ({
  name: "",
  phone: "",
  email: "",
  password: "",
  pin: "",
  roleId: "",
  accessLocations: ["retail"],
  primaryLocation: "retail",
  allowLogin: true,
  isActive: true,
  basicSalary: "",
  joinDate: "",
  bankName: "",
  bankAccountName: "",
  bankAccountNumber: "",
  kbzpayPhone: "",
  cbpayPhone: "",
  ayapayPhone: "",
  hasPassword: false,
  hasPin: false,
});

function toUserDraft(u: StaffUser): UserDraft {
  return {
    id: u.id,
    name: u.name,
    phone: u.phone,
    email: u.email ?? "",
    password: "",
    pin: "",
    roleId: u.roleId ?? "",
    accessLocations: u.accessLocations.filter(
      (l): l is StockLocation =>
        l === "retail" || l === "wholesale" || l === "warehouse",
    ),
    primaryLocation: u.primaryLocation
      ? (u.primaryLocation as StockLocation)
      : "retail",
    allowLogin: u.allowLogin,
    isActive: u.isActive,
    basicSalary: u.basicSalary === null ? "" : String(u.basicSalary),
    joinDate: u.joinDate ?? "",
    bankName: u.bankName,
    bankAccountName: u.bankAccountName,
    bankAccountNumber: u.bankAccountNumber,
    kbzpayPhone: u.kbzpayPhone,
    cbpayPhone: u.cbpayPhone,
    ayapayPhone: u.ayapayPhone,
    hasPassword: u.hasPassword,
    hasPin: u.hasPin,
  };
}

type RoleDraft = {
  id?: number;
  name: string;
  description: string;
  permissions: string[];
  isBuiltinAdmin: boolean;
};

const emptyRoleDraft = (): RoleDraft => ({
  name: "",
  description: "",
  permissions: [],
  isBuiltinAdmin: false,
});

function toRoleDraft(r: Role): RoleDraft {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    permissions: [...r.permissions],
    isBuiltinAdmin: r.isBuiltinAdmin,
  };
}

// ---------- small pieces ----------

function Badge({ children, tone }: { children: string; tone: "ok" | "dim" | "danger" }) {
  const cls =
    tone === "ok"
      ? "bg-[var(--ok-bg)] text-[var(--ok)]"
      : tone === "danger"
        ? "bg-[var(--danger-bg)] text-[var(--danger)]"
        : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${cls}`}>{children}</span>
  );
}

const inputCls =
  "mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[var(--text)] outline-none focus:border-[var(--accent)]";
const labelCls = "text-sm font-semibold text-[var(--text)]";

function PermissionSummary({
  permissions,
  sections,
}: {
  permissions: string[];
  sections: PermSection[];
}) {
  if (permissions.length === 0)
    return <p className="text-sm text-[var(--dim)]">ခွင့်ပြုချက် မရှိပါ</p>;
  return (
    <div className="space-y-1.5">
      {sections.map((s) => {
        const mine = s.keys.filter((k) => permissions.includes(k.key));
        if (mine.length === 0) return null;
        return (
          <p key={s.section} className="text-[13px] leading-relaxed">
            <span className="font-bold text-[var(--text)]">{s.label}:</span>{" "}
            <span className="text-[var(--dim)]">{mine.map((k) => k.label).join(" · ")}</span>
          </p>
        );
      })}
    </div>
  );
}

// ---------- main screen ----------

export function UsersScreen() {
  const [view, setView] = useState<"users" | "roles">("users");
  return (
    <div className="mx-auto max-w-[1400px] px-3 pb-28 pt-3 sm:px-4 lg:px-6 lg:pb-8">
      <div
        role="tablist"
        aria-label="User နဲ့ Role ရွေးရန်"
        className="flex rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1"
      >
        {(
          [
            { id: "users", label: "Users (ဝန်ထမ်းများ)" },
            { id: "roles", label: "Roles (ခွင့်ပြုချက်)" },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={view === t.id}
            onClick={() => setView(t.id)}
            className={`flex-1 rounded-lg py-2 text-sm font-bold ${
              view === t.id
                ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                : "text-[var(--dim)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {view === "users" ? <UsersView /> : <RolesView />}
    </div>
  );
}

// ---------- users ----------

function UsersView() {
  const { viewerAuth } = useAuth();
  const { stockLocs, labelMM: locLabelMM } = useLocations();
  const queryClient = useQueryClient();
  const usersQ = useQuery({ queryKey: ["staffUsers"], queryFn: () => api.listUsers({ viewerAuth }) });
  const rolesQ = useQuery({ queryKey: ["roles"], queryFn: () => api.listRoles({ viewerAuth }) });
  const sectionsQ = useQuery({
    queryKey: ["permissionSections"],
    queryFn: () => api.listPermissionSections({}),
  });
  const [draft, setDraft] = useState<UserDraft | null>(null);
  const [formError, setFormError] = useState("");
  const [detailId, setDetailId] = useState<number | null>(null);
  const [confirmBlockId, setConfirmBlockId] = useState<number | null>(null);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["staffUsers"] });
    queryClient.invalidateQueries({ queryKey: ["roles"] });
  };

  const save = useMutation({
    mutationFn: async (d: UserDraft) =>
      await api.saveUser({
        id: d.id,
        name: d.name.trim(),
        phone: d.phone.trim(),
        email: d.email.trim() === "" ? undefined : d.email.trim(),
        password: d.password === "" ? undefined : d.password,
        pin: d.pin === "" ? undefined : d.pin,
        roleId: Number(d.roleId),
        accessLocations: d.accessLocations,
        primaryLocation: d.primaryLocation,
        allowLogin: d.allowLogin,
        isActive: d.isActive,
        basicSalary: d.basicSalary.trim() === "" ? null : Number(d.basicSalary),
        joinDate: d.joinDate === "" ? null : d.joinDate,
        bankName: d.bankName.trim(),
        bankAccountName: d.bankAccountName.trim(),
        bankAccountNumber: d.bankAccountNumber.trim(),
        kbzpayPhone: d.kbzpayPhone.trim(),
        cbpayPhone: d.cbpayPhone.trim(),
        ayapayPhone: d.ayapayPhone.trim(),
        viewerAuth,
      }),
    onSuccess: () => {
      setDraft(null);
      setFormError("");
      invalidate();
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const toggleActive = useMutation({
    mutationFn: async (v: { id: number; isActive: boolean }) =>
      await api.setUserActive({ ...v, viewerAuth }),
    onSuccess: invalidate,
    onError: (e) => setFormError(e instanceof Error ? e.message : "ပြောင်းလို့ မရပါ"),
  });

  const blockUser = useMutation({
    mutationFn: async (id: number) => await api.deleteUser({ id, viewerAuth }),
    onSuccess: () => {
      setConfirmBlockId(null);
      setDraft(null);
      invalidate();
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "ပိတ်လို့ မရပါ"),
  });

  function submit() {
    if (!draft) return;
    if (!draft.name.trim()) return setFormError("နာမည် ထည့်ပါ");
    if (!draft.phone.trim()) return setFormError("ဖုန်းနံပါတ် ထည့်ပါ — ဖုန်းက login ID ပါ");
    if (draft.roleId === "") return setFormError("Role ရွေးပါ");
    if (draft.pin !== "" && !/^\d{4}$/.test(draft.pin))
      return setFormError("PIN က ဂဏန်း 4 လုံး အတိအကျ ဖြစ်ရပါမယ်");
    if (draft.password !== "" && draft.password.length < 4)
      return setFormError("Password က အနည်းဆုံး 4 လုံး ရှိရပါမယ်");
    if (!draft.id && draft.allowLogin && draft.password === "" && draft.pin === "")
      return setFormError("Login ဝင်ဖို့ Password သို့မဟုတ် PIN တစ်ခုခု ထည့်ပါ");
    if (draft.basicSalary.trim() !== "" && Number.isNaN(Number(draft.basicSalary)))
      return setFormError("လစာကို ဂဏန်းနဲ့ ထည့်ပါ");
    setFormError("");
    save.mutate(draft);
  }

  const users = usersQ.data?.users ?? [];
  const roles = rolesQ.data?.roles ?? [];
  const sections = sectionsQ.data?.sections ?? [];

  return (
    <div className="mt-3">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-sm text-[var(--dim)]">
          User အရင် သတ်မှတ်ပြီး Role ပေးပါ — login က ဖုန်းနံပါတ်၊ counter မှာ PIN 4 လုံးနဲ့
          မြန်မြန် ဝင်လို့ရပါတယ်။
        </p>
        <button
          type="button"
          onClick={() => {
            setDraft(emptyUserDraft());
            setFormError("");
          }}
          className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
        >
          + User အသစ်
        </button>
      </div>

      {usersQ.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {usersQ.data && users.length === 0 && (
        <p className="py-10 text-center text-[var(--dim)]">
          User မရှိသေးပါ — «+ User အသစ်» နှိပ်ပြီး ပထမဆုံး ဝန်ထမ်း ထည့်ပါ
        </p>
      )}

      {users.length > 0 && (
      <DataTable ariaLabel="Users" minWidth={980}>
        <thead><tr><Th>User</Th><Th>Role</Th><Th>ဖုန်း</Th><Th>အဓိကနေရာ</Th><Th>Status</Th><Th>Login</Th><Th>Action</Th></tr></thead>
        <tbody>
        {users.map((u) => (
          <Fragment key={u.id}>
            <tr className={u.isActive ? "" : "opacity-60"}>
              <Td className="min-w-44 font-bold">{u.name}</Td>
              <Td className="whitespace-nowrap">{u.roleName || "—"}</Td>
              <Td className="whitespace-nowrap tabular-nums">{u.phone}</Td>
              <Td className="whitespace-nowrap">{locLabelMM(u.primaryLocation)}</Td>
              <Td>{u.isActive ? <Badge tone="ok">Active</Badge> : <Badge tone="danger">ပိတ်ထားသည်</Badge>}</Td>
              <Td>
                <span className="flex flex-wrap gap-1.5">
                  {u.allowLogin ? <Badge tone="dim">Login ရသည်</Badge> : <Badge tone="dim">Login မရပါ</Badge>}
                  {u.hasPin && <Badge tone="dim">PIN ရှိသည်</Badge>}
                  {u.hasPassword && <Badge tone="dim">Password ရှိသည်</Badge>}
                </span>
              </Td>
              <Td>
                <span className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => { setDraft(toUserDraft(u)); setFormError(""); }} aria-label={`${u.name} ပြင်မယ်`} className="rounded-md bg-[var(--surface-alt)] px-3 py-1 text-[13px] font-semibold text-[var(--text)]">ပြင်မယ်</button>
                  <button type="button" onClick={() => setDetailId(detailId === u.id ? null : u.id)} aria-expanded={detailId === u.id} aria-label={`${u.name} အသေးစိတ်`} className="rounded-md bg-[var(--surface-alt)] px-3 py-1 text-[13px] font-semibold text-[var(--text)]">အသေးစိတ်</button>
                  <button type="button" onClick={() => toggleActive.mutate({ id: u.id, isActive: !u.isActive })} aria-label={u.isActive ? `${u.name} ကို ပိတ်မယ်` : `${u.name} ကို ပြန်ဖွင့်မယ်`} className={`rounded-md px-3 py-1 text-[13px] font-semibold ${u.isActive ? "bg-[var(--danger-bg)] text-[var(--danger)]" : "bg-[var(--ok-bg)] text-[var(--ok)]"}`}>{u.isActive ? "ပိတ်မယ်" : "ပြန်ဖွင့်မယ်"}</button>
                </span>
              </Td>
            </tr>
            {detailId === u.id && (
              <tr>
                <Td colSpan={7}>
                  <div className="space-y-1 text-[13px] text-[var(--dim)]">
                    <p><span className="font-semibold text-[var(--text)]">ဝင်ခွင့်ရှိတဲ့နေရာ:</span> {u.accessLocations.length > 0 ? u.accessLocations.map((l) => locLabelMM(l)).join(" · ") : "မသတ်မှတ်ရသေး"}</p>
                    {u.email && <p><span className="font-semibold text-[var(--text)]">Email:</span> {u.email}</p>}
                    <p>
                      <span className="font-semibold text-[var(--text)]">အခြေခံလစာ:</span> {u.basicSalary !== null ? `${ks(u.basicSalary)} / လ` : "မထည့်ရသေး"}
                      {u.joinDate && <>{ " "}· <span className="font-semibold text-[var(--text)]">ခန့်တဲ့နေ့:</span> {fmtDate(u.joinDate)}</>}
                    </p>
                    {(u.bankName || u.bankAccountNumber) && <p><span className="font-semibold text-[var(--text)]">ဘဏ်အကောင့်:</span> {[u.bankName, u.bankAccountName, u.bankAccountNumber].filter(Boolean).join(" · ")}</p>}
                    {(u.kbzpayPhone || u.cbpayPhone || u.ayapayPhone) && (
                      <p><span className="font-semibold text-[var(--text)]">Pay နံပါတ်:</span> {[u.kbzpayPhone && `KBZPay ${u.kbzpayPhone}`, u.cbpayPhone && `CB Pay ${u.cbpayPhone}`, u.ayapayPhone && `AYA Pay ${u.ayapayPhone}`].filter(Boolean).join(" · ")}</p>
                    )}
                  </div>
                </Td>
              </tr>
            )}
          </Fragment>
        ))}
        </tbody>
      </DataTable>
      )}

      <PinLoginPanel users={users} sections={sections} />

      {draft && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <h2 className="text-lg font-extrabold text-[var(--text)]">
              {draft.id ? "User ပြင်မယ်" : "User အသစ် ထည့်မယ်"}
            </h2>

            <h3 className="mt-4 text-sm font-extrabold uppercase tracking-wide text-[var(--accent)]">
              Login အချက်အလက်
            </h3>
            <div className="mt-2 space-y-3">
              <div>
                <label htmlFor="u-phone" className={labelCls}>ဖုန်းနံပါတ် (Login ID) *</label>
                <input
                  {...FIELDS.saveUser.phone}
                  id="u-phone"
                  type="tel"
                  inputMode="tel"
                  value={draft.phone}
                  onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                  placeholder="09xxxxxxxxx"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="u-password" className={labelCls}>
                  Password {draft.id ? "(မပြောင်းချင်ရင် အလွတ်ထားပါ)" : ""}
                </label>
                <input
                  {...FIELDS.saveUser.password}
                  id="u-password"
                  type="password"
                  autoComplete="new-password"
                  value={draft.password}
                  onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                  placeholder={draft.hasPassword ? "Password အသစ် ထည့်ရန်" : "Password"}
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="u-pin" className={labelCls}>
                  PIN 4 လုံး (counter မြန်မြန် login) {draft.id ? "(မပြောင်းချင်ရင် အလွတ်ထားပါ)" : ""}
                </label>
                <input
                  {...FIELDS.saveUser.pin}
                  id="u-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={draft.pin}
                  onChange={(e) =>
                    setDraft({ ...draft, pin: e.target.value.replace(/[^\d]/g, "") })
                  }
                  placeholder={draft.hasPin ? "PIN အသစ် ထည့်ရန်" : "1234"}
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="u-email" className={labelCls}>
                  Email (မထည့်လည်း ရပါတယ် — password မေ့မှ လိုပါတယ်)
                </label>
                <input
                  {...FIELDS.saveUser.email}
                  id="u-email"
                  type="email"
                  value={draft.email}
                  onChange={(e) => setDraft({ ...draft, email: e.target.value })}
                  placeholder="name@example.com"
                  className={inputCls}
                />
              </div>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
                  <input
                    type="checkbox"
                    aria-label="Login ဝင်ခွင့်ပေးမယ်"
                    checked={draft.allowLogin}
                    onChange={(e) => setDraft({ ...draft, allowLogin: e.target.checked })}
                    className="h-5 w-5 accent-[var(--accent)]"
                  />
                  Login ဝင်ခွင့်ပေးမယ်
                </label>
                <label className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
                  <input
                    type="checkbox"
                    aria-label="Active (အသုံးပြုနေသည်)"
                    checked={draft.isActive}
                    onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                    className="h-5 w-5 accent-[var(--accent)]"
                  />
                  Active (အသုံးပြုနေသည်)
                </label>
              </div>
            </div>

            <h3 className="mt-5 text-sm font-extrabold uppercase tracking-wide text-[var(--accent)]">
              အခြေခံ အချက်အလက်
            </h3>
            <div className="mt-2 space-y-3">
              <div>
                <label htmlFor="u-name" className={labelCls}>နာမည် *</label>
                <input
                  {...FIELDS.saveUser.name}
                  id="u-name"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="ဝန်ထမ်းနာမည်"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor="u-role" className={labelCls}>Role *</label>
                <select
                  id="u-role"
                  value={draft.roleId}
                  onChange={(e) =>
                    setDraft({ ...draft, roleId: e.target.value === "" ? "" : Number(e.target.value) })
                  }
                  className={inputCls}
                  aria-label="Role ရွေးရန်"
                >
                  <option value="">— Role ရွေးပါ —</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <span className={labelCls}>ဝင်ခွင့်ရှိတဲ့နေရာ (Access locations)</span>
                <div className="mt-1.5 flex flex-wrap gap-3">
                  {stockLocs.map((loc) => (
                    <label
                      key={loc.code}
                      className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]"
                    >
                      <input
                        type="checkbox"
                        aria-label={`ဝင်ခွင့်ရှိတဲ့နေရာ ${locLabelMM(loc.code)}`}
                        checked={draft.accessLocations.includes(loc.code)}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            accessLocations: e.target.checked
                              ? [...draft.accessLocations, loc.code]
                              : draft.accessLocations.filter((l) => l !== loc.code),
                          })
                        }
                        className="h-5 w-5 accent-[var(--accent)]"
                      />
                      {locLabelMM(loc.code)}
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <label htmlFor="u-primary" className={labelCls}>အဓိက အလုပ်နေရာ</label>
                <select
                  id="u-primary"
                  value={draft.primaryLocation}
                  onChange={(e) =>
                    setDraft({ ...draft, primaryLocation: e.target.value as StockLocation })
                  }
                  className={inputCls}
                  aria-label="အဓိက အလုပ်နေရာ ရွေးရန်"
                >
                  {stockLocs.map((loc) => (
                    <option key={loc.code} value={loc.code}>
                      {locLabelMM(loc.code)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <h3 className="mt-5 text-sm font-extrabold uppercase tracking-wide text-[var(--accent)]">
              လစာ & ငွေပေးချေမှု
            </h3>
            <div className="mt-2 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="u-salary" className={labelCls}>အခြေခံလစာ (Ks / လ)</label>
                  <input
                    {...FIELDS.saveUser.basicSalary}
                    id="u-salary"
                    inputMode="numeric"
                    value={draft.basicSalary}
                    onChange={(e) =>
                      setDraft({ ...draft, basicSalary: e.target.value.replace(/[^\d]/g, "") })
                    }
                    placeholder="300000"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="u-join" className={labelCls}>ခန့်တဲ့နေ့</label>
                  <input
                    {...FIELDS.saveUser.joinDate}
                    id="u-join"
                    type="date"
                    value={draft.joinDate}
                    onChange={(e) => setDraft({ ...draft, joinDate: e.target.value })}
                    className={inputCls}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="u-bank" className={labelCls}>ဘဏ်နာမည်</label>
                  <input
                    {...FIELDS.saveUser.bankName}
                    id="u-bank"
                    value={draft.bankName}
                    onChange={(e) => setDraft({ ...draft, bankName: e.target.value })}
                    placeholder="KBZ Bank"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="u-bankholder" className={labelCls}>အကောင့်ပိုင်ရှင် နာမည်</label>
                  <input
                    {...FIELDS.saveUser.bankAccountName}
                    id="u-bankholder"
                    value={draft.bankAccountName}
                    onChange={(e) => setDraft({ ...draft, bankAccountName: e.target.value })}
                    className={inputCls}
                  />
                </div>
              </div>
              <div>
                <label htmlFor="u-bankno" className={labelCls}>ဘဏ်အကောင့် နံပါတ်</label>
                <input
                  {...FIELDS.saveUser.bankAccountNumber}
                  id="u-bankno"
                  inputMode="numeric"
                  value={draft.bankAccountNumber}
                  onChange={(e) => setDraft({ ...draft, bankAccountNumber: e.target.value })}
                  className={inputCls}
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label htmlFor="u-kbzpay" className={labelCls}>KBZPay</label>
                  <input
                    {...FIELDS.saveUser.kbzpayPhone}
                    id="u-kbzpay"
                    type="tel"
                    inputMode="tel"
                    value={draft.kbzpayPhone}
                    onChange={(e) => setDraft({ ...draft, kbzpayPhone: e.target.value })}
                    placeholder="09…"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="u-cbpay" className={labelCls}>CB Pay</label>
                  <input
                    {...FIELDS.saveUser.cbpayPhone}
                    id="u-cbpay"
                    type="tel"
                    inputMode="tel"
                    value={draft.cbpayPhone}
                    onChange={(e) => setDraft({ ...draft, cbpayPhone: e.target.value })}
                    placeholder="09…"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="u-ayapay" className={labelCls}>AYA Pay</label>
                  <input
                    {...FIELDS.saveUser.ayapayPhone}
                    id="u-ayapay"
                    type="tel"
                    inputMode="tel"
                    value={draft.ayapayPhone}
                    onChange={(e) => setDraft({ ...draft, ayapayPhone: e.target.value })}
                    placeholder="09…"
                    className={inputCls}
                  />
                </div>
              </div>
            </div>

            {draft.id && (
              <div className="mt-4 border-t border-[var(--border)] pt-3">
                {confirmBlockId === draft.id ? (
                  <div className="flex items-center gap-2">
                    <p className="flex-1 text-sm font-semibold text-[var(--danger)]">
                      ဒီ user ကို ပိတ်ပြီး login ပိတ်မှာ သေချာပါသလား?
                    </p>
                    <button
                      type="button"
                      onClick={() => draft.id && blockUser.mutate(draft.id)}
                      className="rounded-lg bg-[var(--danger)] px-3 py-1.5 text-sm font-bold text-white"
                    >
                      ပိတ်မယ်
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmBlockId(null)}
                      className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)]"
                    >
                      မပိတ်တော့ဘူး
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => draft.id && setConfirmBlockId(draft.id)}
                    className="text-sm font-semibold text-[var(--danger)] underline underline-offset-2"
                  >
                    ဒီ user ကို ပိတ်ပြီး login ပိတ်မယ်
                  </button>
                )}
              </div>
            )}
            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {formError && (
                <p role="alert" className="mb-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {formError}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDraft(null)}
                  className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-2.5 font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ဘူး
                </button>
                <button
                  type="button"
                  onClick={submit}
                  disabled={save.isPending}
                  className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {save.isPending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- PIN / password test login ----------
// The REAL login now happens at app start (LoginScreen in auth.tsx —
// who logs in decides the Admin / Staff view). This panel stays as a
// quick credential check inside the Users tab: it verifies a user's
// PIN/password and shows the role + permissions that login would get,
// without switching the current session.

function PinLoginPanel({
  users,
  sections,
}: {
  users: StaffUser[];
  sections: PermSection[];
}) {
  const { labelMM: locLabelMM } = useLocations();
  const [mode, setMode] = useState<"pin" | "password">("pin");
  const [phone, setPhone] = useState("");
  const [pinValue, setPinValue] = useState("");
  const [passwordValue, setPasswordValue] = useState("");
  const [error, setError] = useState("");
  const [signedIn, setSignedIn] = useState<AuthUser | null>(null);

  const verify = useMutation({
    mutationFn: async () =>
      mode === "pin"
        ? await api.verifyPin({ phone: phone.trim(), pin: pinValue })
        : await api.verifyLogin({ phone: phone.trim(), password: passwordValue }),
    onSuccess: (res) => {
      if (res.ok && res.user) {
        setSignedIn(res.user);
        setError("");
        setPinValue("");
        setPasswordValue("");
      } else {
        setSignedIn(null);
        setError(res.message);
      }
    },
    onError: (e) => {
      setSignedIn(null);
      setError(e instanceof Error ? e.message : "စစ်လို့ မရပါ — ပြန်စမ်းပါ");
    },
  });

  function submit() {
    if (!phone.trim()) return setError("ဖုန်းနံပါတ် ထည့်ပါ");
    if (mode === "pin" && !/^\d{4}$/.test(pinValue))
      return setError("PIN က ဂဏန်း 4 လုံး အတိအကျ ထည့်ပါ");
    if (mode === "password" && passwordValue === "") return setError("Password ထည့်ပါ");
    setError("");
    verify.mutate();
  }

  const pickable = users.filter((u) => u.isActive && (mode === "pin" ? u.hasPin : u.hasPassword));

  return (
    <section
      aria-label="PIN နဲ့ စမ်းဝင်ရန်"
      className="mt-5 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3.5"
    >
      <h2 className="font-extrabold text-[var(--text)]">PIN နဲ့ စမ်းဝင်ကြည့်ရန်</h2>
      <p className="mt-0.5 text-[13px] text-[var(--dim)]">
        တကယ့် login က app ဖွင့်ဖွင့်ချင်း မျက်နှာပြင်မှာ ဝင်ရတာပါ (ဘယ်သူ ဝင်လဲပေါ် မူတည်ပြီး
        Admin view / Staff view ကွဲပါတယ်)။ ဒီ panel ကတော့ user တစ်ယောက်ရဲ့ PIN/password
        မှန်/မမှန်နဲ့ သူ့ role ရဲ့ ခွင့်ပြုချက်တွေကို ဒီနေရာမှာပဲ စစ်ကြည့်ဖို့ပါ —
        အခု ဝင်ထားတဲ့ session ကို မပြောင်းပါ။
      </p>

      <div className="mt-3 flex rounded-lg border border-[var(--border)] p-1">
        {(
          [
            { id: "pin", label: "PIN 4 လုံး" },
            { id: "password", label: "Password" },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            aria-pressed={mode === t.id}
            onClick={() => {
              setMode(t.id);
              setPinValue("");
              setPasswordValue("");
              setError("");
              setSignedIn(null);
            }}
            className={`flex-1 rounded-md py-1.5 text-sm font-bold ${
              mode === t.id ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "text-[var(--dim)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="mt-3 space-y-3">
        <div>
          <label htmlFor="pin-user" className={labelCls}>User ရွေးရန် (သို့မဟုတ် ဖုန်း ရိုက်ထည့်ပါ)</label>
          <select
            id="pin-user"
            value={pickable.some((u) => u.phone === phone) ? phone : ""}
            onChange={(e) => setPhone(e.target.value)}
            className={inputCls}
            aria-label="စမ်းဝင်မယ့် user ရွေးရန်"
          >
            <option value="">— User ရွေးပါ —</option>
            {pickable.map((u) => (
              <option key={u.id} value={u.phone}>
                {u.name} ({u.roleName || "Role မရှိ"}) — {u.phone}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="pin-phone" className={labelCls}>ဖုန်းနံပါတ်</label>
            <input
              {...FIELDS.verifyPin.phone}
              id="pin-phone"
              type="tel"
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="09xxxxxxxxx"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="pin-secret" className={labelCls}>
              {mode === "pin" ? "PIN 4 လုံး" : "Password"}
            </label>
            {mode === "pin" ? (
              <input
                {...FIELDS.verifyPin.pin}
                id="pin-secret"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                value={pinValue}
                onChange={(e) => setPinValue(e.target.value.replace(/[^\d]/g, ""))}
                placeholder="••••"
                className={inputCls}
              />
            ) : (
              <input
                {...FIELDS.verifyLogin.password}
                id="pin-secret"
                type="password"
                autoComplete="off"
                value={passwordValue}
                onChange={(e) => setPasswordValue(e.target.value)}
                placeholder="Password"
                className={inputCls}
              />
            )}
          </div>
        </div>
        {error && (
          <p role="alert" className="rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
            {error}
          </p>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={verify.isPending}
          className="w-full rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
        >
          {verify.isPending ? "စစ်နေပါတယ်…" : "စမ်းဝင်မယ်"}
        </button>
      </div>

      {signedIn && (
        <div className="mt-3 rounded-lg bg-[var(--ok-bg)] p-3">
          <p className="font-extrabold text-[var(--ok)]">
            ဝင်ရောက်ခွင့်ရ: {signedIn.name} ({signedIn.roleName || "Role မရှိ"})
          </p>
          <p className="mt-0.5 text-[13px] tabular-nums text-[var(--dim)]">
            {signedIn.phone} · အဓိကနေရာ{" "}
            {locLabelMM(signedIn.primaryLocation)}
            {signedIn.accessLocations.length > 0 &&
              ` · ဝင်ခွင့်ရှိတဲ့နေရာ: ${signedIn.accessLocations
                .map((l) => locLabelMM(l))
                .join(" · ")}`}
          </p>
          <div className="mt-2">
            <PermissionSummary permissions={signedIn.permissions} sections={sections} />
          </div>
          <button
            type="button"
            onClick={() => setSignedIn(null)}
            className="mt-2 text-[13px] font-semibold text-[var(--ok)] underline underline-offset-2"
          >
            ပိတ်မယ်
          </button>
        </div>
      )}
    </section>
  );
}

// ---------- roles ----------

function RolesView() {
  const { viewerAuth } = useAuth();
  const queryClient = useQueryClient();
  const rolesQ = useQuery({ queryKey: ["roles"], queryFn: () => api.listRoles({ viewerAuth }) });
  const sectionsQ = useQuery({
    queryKey: ["permissionSections"],
    queryFn: () => api.listPermissionSections({}),
  });
  const [draft, setDraft] = useState<RoleDraft | null>(null);
  const [formError, setFormError] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["roles"] });
    queryClient.invalidateQueries({ queryKey: ["staffUsers"] });
  };

  const save = useMutation({
    mutationFn: async (d: RoleDraft) =>
      await api.saveRole({
        id: d.id,
        name: d.name.trim(),
        description: d.description.trim(),
        permissions: d.permissions,
        viewerAuth,
      }),
    onSuccess: () => {
      setDraft(null);
      setFormError("");
      invalidate();
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "သိမ်းလို့ မရပါ"),
  });

  const remove = useMutation({
    mutationFn: async (id: number) => await api.deleteRole({ id, viewerAuth }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      invalidate();
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "ဖျက်လို့ မရပါ"),
  });

  function submit() {
    if (!draft) return;
    if (!draft.name.trim()) return setFormError("Role နာမည် ထည့်ပါ");
    setFormError("");
    save.mutate(draft);
  }

  function togglePerm(key: string) {
    if (!draft) return;
    setDraft({
      ...draft,
      permissions: draft.permissions.includes(key)
        ? draft.permissions.filter((p) => p !== key)
        : [...draft.permissions, key],
    });
  }

  function toggleSection(section: PermSection, on: boolean) {
    if (!draft) return;
    const keys = section.keys.map((k) => k.key);
    setDraft({
      ...draft,
      permissions: on
        ? [...new Set([...draft.permissions, ...keys])]
        : draft.permissions.filter((p) => !keys.includes(p)),
    });
  }

  const roles = rolesQ.data?.roles ?? [];
  const sections = sectionsQ.data?.sections ?? [];

  return (
    <div className="mt-3">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-sm text-[var(--dim)]">
          Role တစ်ခုချင်းမှာ ဘယ်အပိုင်းတွေ လုပ်ခွင့်ရှိလဲ checkbox နဲ့ သတ်မှတ်ပါ — Admin2 ပုံစံလိုပဲ
          user/role စီမံတာနဲ့ အမြတ် report ကို သီးသန့် ပိတ်ထားလို့ရပါတယ်။
        </p>
        <button
          type="button"
          onClick={() => {
            setDraft(emptyRoleDraft());
            setFormError("");
          }}
          className="shrink-0 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--accent-ink)]"
        >
          + Role အသစ်
        </button>
      </div>

      {rolesQ.isPending && <p className="py-10 text-center text-[var(--dim)]">ဖွင့်နေပါတယ်…</p>}
      {formError && !draft && (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
          {formError}
        </p>
      )}

      {roles.length > 0 && (
      <DataTable ariaLabel="Roles" minWidth={920}>
        <thead><tr><Th>Role</Th><Th>ရှင်းလင်းချက်</Th><Th numeric>ခွင့်ပြုချက်</Th><Th numeric>User</Th><Th>Permissions</Th><Th>Action</Th></tr></thead>
        <tbody>
        {roles.map((r) => (
          <tr key={r.id}>
            <Td className="min-w-40 font-bold">
              {r.name}
              {r.isBuiltinAdmin && <span className="ml-2"><Badge tone="ok">Built-in</Badge></span>}
            </Td>
            <Td className="min-w-44 text-[13px] text-[var(--dim)]">{r.description || "—"}</Td>
            <Td numeric>{r.permissions.length} ခု</Td>
            <Td numeric>{r.userCount} ယောက်</Td>
            <Td className="min-w-64"><PermissionSummary permissions={r.permissions} sections={sections} /></Td>
            <Td>
              <span className="flex flex-wrap gap-1.5">
                <button type="button" onClick={() => { setDraft(toRoleDraft(r)); setFormError(""); }} aria-label={`${r.name} role ပြင်မယ်`} className="rounded-md bg-[var(--surface-alt)] px-3 py-1 text-[13px] font-semibold text-[var(--text)]">ပြင်မယ်</button>
                {!r.isBuiltinAdmin && (confirmDeleteId === r.id ? (
                  <>
                    <button type="button" onClick={() => remove.mutate(r.id)} aria-label={`${r.name} role တကယ် ဖျက်မယ်`} className="rounded-md bg-[var(--danger)] px-3 py-1 text-[13px] font-bold text-white">တကယ်ဖျက်မယ်</button>
                    <button type="button" onClick={() => setConfirmDeleteId(null)} className="rounded-md bg-[var(--surface-alt)] px-3 py-1 text-[13px] font-semibold text-[var(--text)]">မဖျက်တော့ဘူး</button>
                  </>
                ) : (
                  <button type="button" onClick={() => setConfirmDeleteId(r.id)} aria-label={`${r.name} role ဖျက်မယ်`} className="rounded-md bg-[var(--danger-bg)] px-3 py-1 text-[13px] font-semibold text-[var(--danger)]">ဖျက်မယ်</button>
                ))}
              </span>
            </Td>
          </tr>
        ))}
        </tbody>
      </DataTable>
      )}

      {draft && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 px-3 pb-20 sm:items-center sm:p-4">
          <div className="flex max-h-[calc(100dvh_-_7rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-[var(--bg)] sm:max-h-[92vh]">
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <h2 className="text-lg font-extrabold text-[var(--text)]">
              {draft.id ? "Role ပြင်မယ်" : "Role အသစ် ထည့်မယ်"}
            </h2>
            <div className="mt-3 space-y-3">
              <div>
                <label htmlFor="r-name" className={labelCls}>Role နာမည် *</label>
                <input
                  {...FIELDS.saveRole.name}
                  id="r-name"
                  value={draft.name}
                  disabled={draft.isBuiltinAdmin}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="ဥပမာ — Supervisor"
                  className={`${inputCls} disabled:opacity-50`}
                />
                {draft.isBuiltinAdmin && (
                  <p className="mt-1 text-xs text-[var(--dim)]">Admin role နာမည် ပြောင်းလို့ မရပါ</p>
                )}
              </div>
              <div>
                <label htmlFor="r-desc" className={labelCls}>ရှင်းလင်းချက်</label>
                <input
                  {...FIELDS.saveRole.description}
                  id="r-desc"
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  placeholder="ဒီ role က ဘယ်သူတွေအတွက်လဲ"
                  className={inputCls}
                />
              </div>
            </div>

            <h3 className="mt-4 text-sm font-extrabold text-[var(--text)]">
              ခွင့်ပြုချက်များ (Permissions) — {draft.permissions.length} ခု ရွေးထားသည်
            </h3>
            <div className="mt-2 space-y-4">
              {sections.map((s) => {
                const allOn = s.keys.every((k) => draft.permissions.includes(k.key));
                return (
                  <fieldset key={s.section} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
                    <legend className="px-1 text-sm font-extrabold text-[var(--text)]">
                      {s.label}
                    </legend>
                    <label className="flex items-center gap-2 text-sm font-bold text-[var(--accent)]">
                      <input
                        type="checkbox"
                        checked={allOn}
                        onChange={(e) => toggleSection(s, e.target.checked)}
                        aria-label={`${s.label} အကုန် ရွေးရန်`}
                        className="h-5 w-5 accent-[var(--accent)]"
                      />
                      အကုန် ရွေးမယ်
                    </label>
                    <div className="mt-2 space-y-2">
                      {s.keys.map((k) => (
                        <label
                          key={k.key}
                          className="flex items-center gap-2 text-sm font-medium text-[var(--text)]"
                        >
                          <input
                            type="checkbox"
                            aria-label={k.label}
                            checked={draft.permissions.includes(k.key)}
                            onChange={() => togglePerm(k.key)}
                            className="h-5 w-5 accent-[var(--accent)]"
                          />
                          {k.label}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                );
              })}
            </div>

            </div>
            <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {formError && (
                <p role="alert" className="mb-2 rounded-lg bg-[var(--danger-bg)] px-3 py-2 text-sm font-semibold text-[var(--danger)]">
                  {formError}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDraft(null)}
                  className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-2.5 font-bold text-[var(--text)]"
                >
                  မလုပ်တော့ဘူး
                </button>
                <button
                  type="button"
                  onClick={submit}
                  disabled={save.isPending}
                  className="flex-1 rounded-xl bg-[var(--accent)] py-2.5 font-bold text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {save.isPending ? "သိမ်းနေပါတယ်…" : "သိမ်းမယ်"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
