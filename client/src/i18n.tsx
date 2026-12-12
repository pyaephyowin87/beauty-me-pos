// Language switcher (Pyae, 2026-12-02): a မြန်မာ / English toggle in the
// POS header, like the website. The whole interface switches language;
// the choice is remembered on THIS device (localStorage) so it survives
// reloads and logins. Burmese is the default.
//
// How strings are translated: components call `const { t } = useLang()`
// and render `t("sell.title")` instead of a hard-coded Burmese literal.
// Keys live in STRINGS below; a missing English entry falls back to the
// Burmese text, so an untranslated string never renders blank or as a
// raw key. Data values (product names, customer names, notes) are never
// translated — only interface chrome.

import {
createContext,
useCallback,
useContext,
useState,
type ReactNode,
} from "react";

export type Lang = "my" | "en";

const STORAGE_KEY = "pos.lang";

function initialLang(): Lang {
  try {
    return localStorage.getItem(STORAGE_KEY) === "en" ? "en" : "my";
  } catch {
    return "my";
  }
}

type Entry = { my: string; en: string };

const STRINGS: Record<string, Entry> = {
  // ----- App shell / header -----
  "shell.today": { my: "ဒီနေ့", en: "Today" },
  "shell.profit": { my: "အမြတ်", en: "Profit" },
  "shell.vouchers": { my: "ဘောင်ချာ", en: "vouchers" },
  "shell.stockAlerts": { my: "Stock သတိပေး", en: "Stock alerts" },
  "shell.items": { my: "မျိုး", en: "items" },
  "shell.loading": { my: "ဖွင့်နေပါတယ်…", en: "Loading…" },
  "shell.roleNone": { my: "Role မရှိ", en: "No role" },
  "shell.adminView": { my: "Admin view", en: "Admin view" },
  "shell.staffView": { my: "Staff view", en: "Staff view" },
  "shell.logout": { my: "ထွက်မယ် (Logout)", en: "Log out" },
  "shell.logoutAria": { my: "Logout ထွက်မယ်", en: "Log out" },
  "shell.stockAlertsAria": { my: "Stock သတိပေးချက်များ ကြည့်မယ်", en: "View stock alerts" },
  "shell.transferApproval": { my: "Transfer ခွင့်ပြုစောင့်", en: "Transfers awaiting approval" },
  "shell.mlmTransferApproval": { my: "MLM Transfer ခွင့်ပြုစောင့်", en: "MLM transfers awaiting approval" },
  "shell.transferApprovalAria": { my: "ခွင့်ပြုစောင့်နေတဲ့ Transfer တွေ ကြည့်မယ်", en: "View transfers awaiting approval" },
  "shell.navAria": { my: "POS အပိုင်းများ", en: "POS sections" },
  "shell.setupMode": {
    my: "Setup mode — User မရှိသေးပါ။ အသုံးပြုသူ tab မှာ Admin user အရင် ဆောက်ပါ၊ နောက်တစ်ခါ ဖွင့်ရင် Login နဲ့ စပါမယ်။",
    en: "Setup mode — no users yet. Create an Admin user in the Users tab first; the POS will start at Login next time.",
  },
  // ----- Bottom nav tabs -----
  "tab.home": { my: "ပင်မ", en: "Home" },
  "tab.sell": { my: "ရောင်းရန်", en: "Sell" },
  "tab.sales": { my: "အရောင်းစာရင်း", en: "Sales" },
  "tab.products": { my: "ပစ္စည်းများ", en: "Products" },
  "tab.stock": { my: "Stock", en: "Stock" },
  "tab.adjustment": { my: "Adjust", en: "Adjust" },
  "tab.purchase": { my: "Purchase", en: "Purchase" },
  "tab.mlm": { my: "MLM", en: "MLM" },
  "tab.reports": { my: "အစီရင်ခံ", en: "Reports" },
  "tab.contacts": { my: "Contact", en: "Contacts" },
  "tab.users": { my: "အသုံးပြုသူ", en: "Users" },
  // ----- Language toggle -----
  "lang.toggleAria": { my: "ဘာသာစကား ပြောင်းရန်", en: "Switch language" },
  // ----- Date range filter -----
  "date.today": { my: "ဒီနေ့ (Today)", en: "Today" },
  "date.yesterday": { my: "မနေ့က (Yesterday)", en: "Yesterday" },
  "date.last7": { my: "Last 7 ရက်", en: "Last 7 days" },
  "date.last30": { my: "Last 30 ရက်", en: "Last 30 days" },
  "date.thisMonth": { my: "ဒီလ (This Month)", en: "This Month" },
  "date.lastMonth": { my: "ပြီးခဲ့တဲ့လ (Last Month)", en: "Last Month" },
  "date.thisYear": { my: "ဒီနှစ် (This Year)", en: "This Year" },
  "date.lastYear": { my: "ပြီးခဲ့တဲ့နှစ် (Last Year)", en: "Last Year" },
  "date.custom": { my: "ကိုယ်ပိုင် (Custom)", en: "Custom Range" },
  "date.from": { my: "မှ", en: "From" },
  "date.to": { my: "ထိ", en: "To" },
  "date.aria": { my: "ရက်စွဲ အပိုင်းအခြား ရွေးရန်", en: "Choose date range" },
  // ----- Common controls -----
  "common.search": { my: "ရှာရန်", en: "Search" },
  "common.add": { my: "အသစ်ထည့်မယ်", en: "Add new" },
  "common.save": { my: "သိမ်းမယ်", en: "Save" },
  "common.saving": { my: "သိမ်းနေပါတယ်…", en: "Saving…" },
  "common.cancel": { my: "မလုပ်တော့ပါ", en: "Cancel" },
  "common.close": { my: "ပိတ်မယ်", en: "Close" },
  "common.edit": { my: "ပြင်မယ်", en: "Edit" },
  "common.delete": { my: "ဖျက်မယ်", en: "Delete" },
  "common.print": { my: "Print ထုတ်မယ်", en: "Print" },
  "common.all": { my: "အားလုံး", en: "All" },
  "common.loading": { my: "ခဏစောင့်ပါ…", en: "Loading…" },
  "common.noResults": { my: "ရှာတာ မတွေ့ပါ", en: "No results found" },
  // ----- Login -----
  "login.title": { my: "Login ဝင်ပါ", en: "Log in" },
  "login.subtitle": {
    my: "ဖုန်းနံပါတ် နဲ့ PIN (သို့) Password ရိုက်ပြီး ဝင်ပါ — Admin နဲ့ ဝင်ရင် အမြတ် နဲ့ အရင်းဈေး မြင်ရတဲ့ Admin view၊ ဝန်ထမ်း နဲ့ ဝင်ရင် အဲ့ဒါတွေ မပါတဲ့ Staff view ပေါ်လာပါမယ်။",
    en: "Enter your phone number and PIN (or password) to sign in — an Admin login sees the Admin view with profit and cost prices; a staff login sees the Staff view without them.",
  },
  "login.modeAria": { my: "Login ပုံစံ ရွေးရန်", en: "Choose sign-in method" },
  "login.pinTab": { my: "PIN 4 လုံး", en: "4-digit PIN" },
  "login.phone": { my: "ဖုန်းနံပါတ်", en: "Phone number" },
  "login.pinLabel": { my: "PIN 4 လုံး", en: "4-digit PIN" },
  "login.submit": { my: "ဝင်မယ်", en: "Log in" },
  "login.checking": { my: "စစ်နေပါတယ်…", en: "Checking…" },
  "login.errPhone": { my: "ဖုန်းနံပါတ် ထည့်ပါ", en: "Enter your phone number" },
  "login.errPin": { my: "PIN က ဂဏန်း 4 လုံး အတိအကျ ထည့်ပါ", en: "Enter exactly 4 digits for the PIN" },
  "login.errPassword": { my: "Password ထည့်ပါ", en: "Enter your password" },
  "login.errGeneric": { my: "ဝင်လို့ မရပါ — ပြန်စမ်းပါ", en: "Could not sign in — try again" },
  "login.failed": { my: "ဖုန်း / PIN မှားနေပါတယ် — ပြန်စစ်ပြီး ထပ်ကြိုးစားပါ", en: "Wrong phone / PIN — check and try again" },
  // ----- Home -----
  "home.greeting": { my: "မင်္ဂလာပါ", en: "Welcome" },
  "home.locationAria": { my: "နေရာ ရွေးရန်", en: "Choose location" },
  "home.allLocations": { my: "နေရာအားလုံး", en: "All locations" },
  "home.totalSales": { my: "စုစုပေါင်း အရောင်း (Total Sales)", en: "Total Sales" },
  "home.netProfit": { my: "အမြတ် (Net)", en: "Net Profit" },
  "home.customerDue": { my: "Customer ပေးရန်ကျန် (Customer Due)", en: "Customer Due" },
  "home.purchaseDue": { my: "Supplier ပေးရန်ကျန် (Purchase Due)", en: "Purchase Due" },
  "home.expense": { my: "အသုံးစရိတ် (Expense)", en: "Expense" },
  "home.last30": { my: "Sales Last 30 Days — ပြီးခဲ့တဲ့ ရက် ၃၀ အရောင်း", en: "Sales Last 30 Days" },
  "home.financialYear": { my: "Sales Current Financial Year — လစဉ် အရောင်း", en: "Sales Current Financial Year" },
  "home.loadError": { my: "ဖွင့်လို့ မရပါ — ပြန်စမ်းကြည့်ပါ", en: "Could not load — try again" },
  "home.retry": { my: "ပြန်စမ်းမယ်", en: "Retry" },
  "home.yearAria": { my: "နှစ် ရွေးရန်", en: "Choose year" },
  "home.prevYear": { my: "အရင်နှစ်", en: "Previous year" },
  "home.nextYear": { my: "နောက်နှစ်", en: "Next year" },
  "home.goSell": { my: "ရောင်းရန်", en: "Sell" },
  "home.goPurchase": { my: "Purchase သွင်း", en: "New Purchase" },
  "home.goStock": { my: "Stock သတိပေးချက်", en: "Stock Alerts" },
  // ----- Sales list -----
  "sales.title": { my: "အရောင်းစာရင်း", en: "Sales" },
  "sales.searchPlaceholder": {
    my: "Invoice No / Customer (Walk-In) / ACN / ဖုန်း / Sell note / Staff note ရှာပါ…",
    en: "Search invoice no / customer (Walk-In) / ACN / phone / notes…",
  },
  // Filter-following summary under the list (Pyae, 2026-12-12): the
  // daily shop-close walk-in cash handover count.
  "sales.summary": { my: "စုစုပေါင်း (filter အတိုင်း)", en: "Summary (filtered)" },
  "sales.summaryVouchers": { my: "ဘောင်ချာ", en: "Vouchers" },
  "sales.summaryAmount": { my: "ကျသင့်ငွေ စုစုပေါင်း", en: "Total amount" },
  "sales.summaryVoided": {
    my: "Voided မပါဝင်ပါ",
    en: "Voided not included",
  },
  "sales.summaryCapped": {
    my: "စာရင်းက နောက်ဆုံး 500 စောင်ပဲ ပြထားတာမို့ အဲ့ထက် အဟောင်းတွေ summary မှာ မပါပါ — ရက်စွဲ ကျဉ်းပြီး စစ်ပါ",
    en: "Only the latest 500 vouchers are loaded, so older ones are not in this summary — narrow the date range",
  },
  "sales.paymentAll": { my: "အားလုံး", en: "All" },
  "sales.shippingAll": { my: "Shipping အားလုံး", en: "All shipping" },
  "sales.ordered": { my: "Ordered", en: "Ordered" },
  "sales.delivered": { my: "Delivered", en: "Delivered" },
  "sales.empty": { my: "ဒီကာလမှာ အရောင်း မရှိသေးပါ", en: "No sales in this period" },
  "sales.voided": { my: "ပယ်ဖျက်ပြီး", en: "Voided" },
  "sales.viewDetails": { my: "View", en: "View" },
  "sales.editVoucher": { my: "✎ Edit", en: "✎ Edit" },
  "sales.void": { my: "Void", en: "Void" },
  "sales.voidConfirm": { my: "တကယ် ပယ်ဖျက်မယ် (stock ပြန်ဝင်မယ်)", en: "Really void (stock goes back)" },
  "sales.sellNote": { my: "Sell note", en: "Sell note" },
  "sales.staffNote": { my: "Staff note", en: "Staff note" },
  "sales.shippingDetails": { my: "Shipping Details", en: "Shipping Details" },
  "sales.searchAria": { my: "အရောင်းစာရင်း ရှာရန်", en: "Search sales" },
  "sales.payFilterAria": { my: "Payment status နဲ့ စစ်ရန်", en: "Filter by payment status" },
  "sales.shipFilterAria": { my: "Shipping status နဲ့ စစ်ရန်", en: "Filter by shipping status" },
  "sales.source": { my: "Source", en: "Source" },
  "sales.sourceAll": { my: "Source အားလုံး", en: "All sources" },
  "sales.sourceMessengerAll": { my: "Messenger (Page အားလုံး)", en: "Messenger (all Pages)" },
  "sales.sourceUnset": { my: "— (မသတ်မှတ်ရသေး)", en: "— (not set)" },
  "sales.sourceFilterAria": { my: "Source နဲ့ စစ်ရန်", en: "Filter by source" },
  "sales.delivering": { my: "Delivering (ပို့နေပြီ)", en: "Delivering" },
  // ----- Website orders queue (Phase 3) -----
  "wo.title": { my: "Website Orders", en: "Website Orders" },
  "wo.newBadge": { my: "Website order အသစ်", en: "New website orders" },
  "wo.refresh": { my: "↻ Order အသစ် စစ်မယ်", en: "↻ Check for new orders" },
  "wo.refreshing": { my: "စစ်နေပါတယ်…", en: "Checking…" },
  "wo.pending": { my: "စောင့်နေဆဲ", en: "Pending" },
  "wo.confirmed": { my: "အတည်ပြုပြီး", en: "Confirmed" },
  "wo.cancelled": { my: "ပယ်ဖျက်ပြီး", en: "Cancelled" },
  "wo.all": { my: "အားလုံး", en: "All" },
  "wo.review": { my: "စစ်ဆေးမယ်", en: "Review" },
  "wo.back": { my: "← စာရင်းဆီ ပြန်မယ်", en: "← Back to list" },
  "wo.emptyPending": {
    my: "စောင့်နေတဲ့ Website order မရှိပါ — order အသစ် တက်လာရင် ဒီမှာ ပေါ်လာပါမယ်",
    en: "No pending website orders — new orders will appear here",
  },
  "wo.empty": { my: "ဒီအမျိုးအစားမှာ order မရှိပါ", en: "No orders in this group" },
  "wo.switchOff": {
    my: "Website ချိတ်ဆက်မှု switch ပိတ်ထားပါတယ် — January ချိတ်မှ order တွေ စဝင်လာပါမယ် (Settings → Website ချိတ်ဆက်မှု)",
    en: "The website connection switch is OFF — orders start arriving once it is switched on in January (Settings → Website connection)",
  },
  "wo.customer": { my: "Customer", en: "Customer" },
  "wo.phone": { my: "ဖုန်း", en: "Phone" },
  "wo.address": { my: "လိပ်စာ", en: "Address" },
  "wo.orderedAt": { my: "Order တင်ချိန်", en: "Ordered at" },
  "wo.items": { my: "ပစ္စည်းများ", en: "Items" },
  "wo.item": { my: "ပစ္စည်း", en: "Item" },
  "wo.qty": { my: "အရေအတွက်", en: "Qty" },
  "wo.unitPrice": { my: "တစ်ခု ဈေး", en: "Unit price" },
  "wo.discount": { my: "Discount", en: "Discount" },
  "wo.lineTotal": { my: "ကျသင့်ငွေ", en: "Amount" },
  "wo.subtotal": { my: "စုစုပေါင်း (Subtotal)", en: "Subtotal" },
  "wo.total": { my: "စုစုပေါင်း ကျသင့်ငွေ", en: "Total" },
  "wo.deliveryFee": { my: "ပို့ခ (ပစ္စည်းရောက်မှ ပေးပါ)", en: "Delivery fee (pay on delivery)" },
  "wo.paymentMethod": { my: "ငွေပေးပုံ", en: "Payment method" },
  "wo.screenshot": { my: "Payment screenshot", en: "Payment screenshot" },
  "wo.screenshotCheck": {
    my: "Customer က ငွေကြိုရှင်းထားတဲ့ screenshot ပါ — အတည်ပြုရင် voucher က Due နဲ့ပဲ ထွက်ပါမယ် (screenshot က ငွေဝင်တဲ့ သက်သေ မဟုတ်ပါ)။ Account က ငွေတကယ်ဝင်တာ စစ်ပြီး Add Payment မှတ်မှ Paid ဖြစ်ပါမယ်",
    en: "The customer prepaid on the website — confirming still opens the voucher Due (a screenshot is not proof the money arrived). Account verifies the money landed, then records Add Payment to make it Paid",
  },
  "wo.noScreenshot": {
    my: "Payment screenshot မပါပါ (COD) — voucher က Due နဲ့ ထွက်ပါမယ်၊ ငွေရမှ Account က Add Payment မှတ်ပါ",
    en: "No payment screenshot (COD) — the voucher opens Due; Account records Add Payment when the money arrives",
  },
  "wo.note": { my: "Customer note", en: "Customer note" },
  "wo.confirm": { my: "အတည်ပြုပြီး Voucher ဖြတ်မယ်", en: "Confirm & cut voucher" },
  "wo.confirming": { my: "Voucher ဖြတ်နေပါတယ်…", en: "Cutting voucher…" },
  "wo.cancelOrder": { my: "ပယ်ဖျက်မယ်", en: "Cancel order" },
  "wo.cancelReason": { my: "ပယ်ဖျက်ရတဲ့ အကြောင်းရင်း", en: "Reason for cancelling" },
  "wo.cancelReasonPlaceholder": {
    my: "ဥပမာ — payment screenshot မမှန်ပါ / customer က ပယ်ဖျက်ခိုင်းတယ်",
    en: "e.g. payment screenshot does not match / customer asked to cancel",
  },
  "wo.cancelReasonRequired": {
    my: "အကြောင်းရင်း တိုတိုလေး ရေးပေးပါ",
    en: "Please write a short reason",
  },
  "wo.cancelConfirm": { my: "တကယ် ပယ်ဖျက်မယ် (website မှာပါ ပယ်ဖျက်မယ်)", en: "Really cancel (also cancels on the website)" },
  "wo.cancelling": { my: "ပယ်ဖျက်နေပါတယ်…", en: "Cancelling…" },
  "wo.voucher": { my: "Voucher", en: "Voucher" },
  "wo.confirmedBy": { my: "အတည်ပြုသူ", en: "Confirmed by" },
  "wo.cancelledBy": { my: "ပယ်ဖျက်သူ", en: "Cancelled by" },
  "wo.pushPending": {
    my: "Website ကို status မပို့ရသေးပါ — နောက် poll မှာ auto ပြန်ပို့ပါမယ်",
    en: "Status not yet sent to the website — it retries automatically on the next poll",
  },
  "wo.selectHint": {
    my: "Order တစ်ခု ရွေးပြီး စစ်ဆေးပါ",
    en: "Pick an order to review it",
  },
  "wo.loadError": { my: "Website order စာရင်း ဖွင့်လို့ မရပါ", en: "Could not load website orders" },
  "wo.statusAria": { my: "Website order အမျိုးအစား ရွေးရန်", en: "Choose website order group" },
  "wo.adminFields": {
    my: "Admin ဖြည့်ရန် — Confirm မနှိပ်ခင်",
    en: "Admin fields — before confirming",
  },
  "wo.channel": { my: "Channel", en: "Channel" },
  "wo.channelLocked": {
    my: "Website order မို့ Channel က Website အဖြစ် auto ပါပါမယ် — ပြင်လို့ မရပါ",
    en: "Channel is Website automatically for website orders — locked",
  },
  "wo.shippingPick": {
    my: "Shipping ရွေးပါ…",
    en: "Pick shipping…",
  },
  "wo.shippingRequired": {
    my: "Shipping (ပို့တဲ့နည်း) ရွေးပြီးမှ Confirm နှိပ်လို့ရပါမယ်",
    en: "Pick a shipping method before confirming",
  },
  "wo.sellNote": { my: "Sell note (မဖြည့်လည်းရ)", en: "Sell note (optional)" },
  "wo.staffNote": { my: "Staff note (မဖြည့်လည်းရ)", en: "Staff note (optional)" },
  "wo.sellNotePlaceholder": {
    my: "ဥပမာ RT(KNO)",
    en: "e.g. RT(KNO)",
  },
  "wo.staffNotePlaceholder": {
    my: "ဥပမာ VIBER",
    en: "e.g. VIBER",
  },
  // ----- Reports -----
  "reports.pick": { my: "Report ရွေးရန်", en: "Choose report" },
  "reports.locationAria": { my: "နေရာ ရွေးရန်", en: "Choose location" },
  "reports.allLocations": { my: "နေရာအားလုံး", en: "All locations" },
  "reports.loading": { my: "တွက်နေပါတယ်…", en: "Loading…" },
  "reports.noneAllowed": {
    my: "ဒီ role အတွက် ကြည့်ခွင့်ရှိတဲ့ Report မရှိသေးပါ — Admin ကို Roles editor မှာ report တွေ tick လုပ်ခိုင်းပါ",
    en: "No reports are allowed for this role yet — ask Admin to tick reports in the Roles editor",
  },
  "reports.noSalesPeriod": { my: "ဒီကာလမှာ အရောင်း မရှိသေးပါ", en: "No sales in this period" },
  "reports.noInvoicePeriod": { my: "ဒီကာလမှာ ဘောင်ချာ မရှိသေးပါ", en: "No invoices in this period" },
  "reports.searchAria": { my: "Profit breakdown ထဲမှာ ရှာရန်", en: "Search in the profit breakdown" },
  "reports.clearSearch": { my: "ရှာထားတာ ရှင်းမယ်", en: "Clear search" },
  "reports.profitTabsAria": { my: "အမြတ် ခွဲကြည့်ရန်", en: "Profit breakdown" },
  "reports.expiry90": { my: "ရက် ၉၀ အတွင်း", en: "Within 90 days" },
  "reports.expiryViewAria": { my: "Expiry ကြည့်ပုံ ရွေးရန်", en: "Choose expiry view" },
  "ptab.products": { my: "ပစ္စည်း (Products)", en: "Products" },
  "ptab.categories": { my: "အမျိုးအစား (Categories)", en: "Categories" },
  "ptab.brands": { my: "Brand", en: "Brands" },
  "ptab.locations": { my: "နေရာ (Locations)", en: "Locations" },
  "ptab.invoice": { my: "ဘောင်ချာ (Invoice)", en: "Invoice" },
  "ptab.date": { my: "ရက်စွဲ (Date)", en: "Date" },
  "ptab.day": { my: "နေ့ (Day)", en: "Day" },
  "ptab.customer": { my: "Customer", en: "Customer" },
  "psearch.products": { my: "ပစ္စည်းနာမည် ရှာပါ…", en: "Search product name…" },
  "psearch.categories": { my: "အမျိုးအစား ရှာပါ…", en: "Search category…" },
  "psearch.brands": { my: "Brand ရှာပါ…", en: "Search brand…" },
  "psearch.locations": { my: "နေရာ ရှာပါ… (Retail / Wholesale)", en: "Search location… (Retail / Wholesale)" },
  "psearch.invoice": { my: "Invoice No ရှာပါ…", en: "Search invoice no…" },
  "psearch.date": { my: "ရက်စွဲ ရှာပါ… (ဥပမာ 01-12-2026)", en: "Search date… (e.g. 01-12-2026)" },
  "psearch.day": { my: "နေ့ ရှာပါ… (ဥပမာ Monday)", en: "Search day… (e.g. Monday)" },
  "psearch.customer": { my: "Customer နာမည် / ဖုန်းနံပါတ် ရှာပါ…", en: "Search customer name / phone…" },
  "ropt.pnl": { my: "အမြတ် / အရှုံး (Profit & Loss)", en: "Profit & Loss" },
  "ropt.purchaseSale": { my: "ဝယ် / ရောင်း (Purchase & Sale)", en: "Purchase & Sale" },
  "ropt.stock": { my: "Stock Report", en: "Stock Report" },
  "ropt.expiry": { my: "Stock Expiry Report", en: "Stock Expiry Report" },
  "ropt.adjustment": { my: "Stock Adjustment Report", en: "Stock Adjustment Report" },
  "ropt.trending": { my: "Trending Products", en: "Trending Products" },
  "ropt.productSell": { my: "Product Sell Report", en: "Product Sell Report" },
  "ropt.productPurchase": { my: "Product Purchase Report", en: "Product Purchase Report" },
  "ropt.batchCost": { my: "Batch ဝယ်ဈေး (Batch Cost Report)", en: "Batch Cost Report" },
  "ropt.purchasePayment": { my: "Purchase Payment Report", en: "Purchase Payment Report" },
  "ropt.sellPayment": { my: "Sell Payment Report", en: "Sell Payment Report" },
  "ropt.supplierCustomer": { my: "Supplier & Customer Report", en: "Supplier & Customer Report" },
  "ropt.expense": { my: "Expense Report", en: "Expense Report" },
  "ropt.activity": { my: "Activity Log", en: "Activity Log" },
  "ropt.voucherEditHistory": { my: "ဘောင်ချာ ပြင်ဆင်မှု မှတ်တမ်း (Voucher Edit History)", en: "Voucher Edit History" },
  "pnl.totalSales": { my: "Total Sales (ရောင်းအား)", en: "Total Sales" },
  "pnl.closingStock": { my: "Closing stock (By purchase price)", en: "Closing stock (by purchase price)" },
  "pnl.cogs": { my: "COGS (ကုန်ကျစရိတ်)", en: "COGS" },
  "pnl.cogsSub": { my: "ရောင်းထွက်တဲ့ batch တွေရဲ့ ဝယ်ဈေးအစစ် (FIFO)", en: "Real batch cost of what was sold (FIFO)" },
  "pnl.gross": { my: "Gross Profit (အကြမ်းအမြတ်)", en: "Gross Profit" },
  "pnl.totalExpense": { my: "Total Expense (စုစုပေါင်း အသုံးစရိတ်)", en: "Total Expense" },
  "pnl.payroll": { my: "Total Payroll (လစာ)", en: "Total Payroll" },
  "pnl.adjLoss": { my: "Stock Adjustment ဆုံး", en: "Stock Adjustment loss" },
  "pnl.adjLossSub": { my: "ရေတွက်လို့ လျော့နေတဲ့ stock ရဲ့ ဝယ်ဈေးတန်ဖိုး", en: "Purchase value of stock counted short" },
  "pnl.adjGain": { my: "Stock Adjustment ပိုတိုး", en: "Stock Adjustment gain" },
  "pnl.adjGainSub": { my: "ရေတွက်လို့ ပိုနေတဲ့ stock ရဲ့ ဝယ်ဈေးတန်ဖိုး", en: "Purchase value of stock counted over" },
  "pnl.net": { my: "Net Profit (အသားတင် အမြတ်)", en: "Net Profit" },
  "pnl.netSub": { my: "Gross Profit − Total Expense − Stock Adjustment ဆုံး", en: "Gross Profit − Total Expense − Stock Adjustment loss" },
  "pnl.note": {
    my: "မှတ်ချက် — COGS ကို opening + purchase − closing နဲ့ မတွက်ဘဲ ရောင်းထွက်တဲ့ batch အစစ်တွေရဲ့ ဝယ်ဈေး (FIFO) နဲ့ တွက်ထားတာမို့ ပိုတိကျပါတယ်။",
    en: "Note — COGS uses the real FIFO batch costs of what was sold, not opening + purchases − closing, so it is more accurate.",
  },
  "pnl.locked": {
    my: "🔒 Profit & Loss ကို Admin view မှာပဲ ပြပါတယ် — အမြတ်၊ COGS နဲ့ Closing stock တန်ဖိုးတွေကို Staff view မှာ မပြပါ။",
    en: "🔒 Profit & Loss is Admin view only — profit, COGS and closing-stock values are not shown in the Staff view.",
  },
  // ----- Expenses -----
  "tab.expense": { my: "အသုံးစရိတ်", en: "Expense" },
  "exp.title": { my: "အသုံးစရိတ် (Expenses)", en: "Expenses" },
  "exp.add": { my: "+ အသုံးစရိတ် အသစ်", en: "+ New Expense" },
  "exp.addTitle": { my: "အသုံးစရိတ် အသစ် ထည့်ရန်", en: "Add Expense" },
  "exp.editTitle": { my: "အသုံးစရိတ် ပြင်ရန်", en: "Edit Expense" },
  "exp.date": { my: "ရက်စွဲ", en: "Date" },
  "exp.category": { my: "အမျိုးအစား (Category)", en: "Category" },
  "exp.newCategory": { my: "＋ Category အသစ် ထည့်မယ်", en: "＋ Add new category" },
  "exp.newCategoryName": { my: "Category နာမည် အသစ်", en: "New category name" },
  "exp.amount": { my: "ပမာဏ (Ks)", en: "Amount (Ks)" },
  "exp.method": { my: "ပေးချေနည်း (Payment Method)", en: "Payment method" },
  "exp.note": { my: "မှတ်ချက်", en: "Note" },
  "exp.repeat": { my: "လစဉ် အလိုအလျောက် ထပ်ထည့်မယ် (Repeat monthly)", en: "Repeat monthly (e.g. rent)" },
  "exp.repeatBadge": { my: "လစဉ် ထပ်ထည့်", en: "Monthly" },
  "exp.autoBadge": { my: "အလိုအလျောက်", en: "Auto" },
  "exp.searchPlaceholder": { my: "Category / မှတ်ချက် ရှာပါ…", en: "Search category / note…" },
  "exp.allCategories": { my: "Category အားလုံး", en: "All categories" },
  "exp.total": { my: "စုစုပေါင်း", en: "Total" },
  "exp.empty": { my: "ဒီကာလမှာ အသုံးစရိတ် မရှိသေးပါ", en: "No expenses in this period" },
  "exp.view": { my: "အသေးစိတ်", en: "Details" },
  "exp.deleteConfirm": { my: "ဒီ အသုံးစရိတ်ကို ဖျက်မှာ သေချာပါသလား?", en: "Delete this expense?" },
  "exp.errAmount": { my: "ပမာဏ ထည့်ပါ", en: "Enter an amount" },
  "exp.errCategory": { my: "Category ရွေးပါ / နာမည် အသစ် ထည့်ပါ", en: "Choose a category or enter a new one" },
  "exp.noPermission": {
    my: "🔒 အသုံးစရိတ် ထည့်/ပြင်/ဖျက် လုပ်ခွင့် မရှိပါ — Roles မှာ Expense permission ဖွင့်ထားတဲ့ သူပဲ လုပ်လို့ရပါတယ်။",
    en: "🔒 You don't have permission to add/edit/delete expenses — only roles with the Expense permission enabled can.",
  },
  "exp.loading": { my: "ဖွင့်နေပါတယ်…", en: "Loading…" },
  "exp.photo": { my: "ဘောင်ချာ / လက်ခံဖြတ်ပိုင်း ပုံ", en: "Voucher / receipt photo" },
  "exp.photoAdd": { my: "ပုံ ထည့်ရန် နှိပ်ပါ (Camera / Gallery)", en: "Tap to add a photo (camera / gallery)" },
  "exp.photoHint": { my: "JPG / PNG · 5MB အောက်", en: "JPG / PNG · under 5MB" },
  "exp.photoChange": { my: "ပုံ ပြောင်းမယ်", en: "Change photo" },
  "exp.photoRemove": { my: "ပုံ ဖယ်မယ်", en: "Remove photo" },
  "exp.photoAlt": { my: "အသုံးစရိတ် ဘောင်ချာ ပုံ", en: "Expense voucher photo" },
  "exp.photoErrType": { my: "ပုံက JPG သို့မဟုတ် PNG ပဲ ရပါတယ်", en: "Photo must be JPG or PNG" },
  "exp.photoErrSize": { my: "ပုံက 5MB ထက် ကြီးနေပါတယ် — ပိုသေးတဲ့ ပုံ ရွေးပေးပါ", en: "Photo is over 5MB — pick a smaller one" },
  "exp.photoErrRead": { my: "ပုံ ဖတ်လို့ မရပါ — နောက်တစ်ပုံ စမ်းကြည့်ပါ", en: "Could not read the photo — try another" },
  "exp.editRow": { my: "ပြင်မယ်", en: "Edit" },
  // ----- Stationery -----
  "tab.stationery": { my: "Stationery", en: "Stationery" },
  // ----- HRM (payroll) -----
  "tab.hrm": { my: "HRM", en: "HRM" },
  // ----- Settings -----
  "tab.settings": { my: "Settings", en: "Settings" },
  "set.title": { my: "Settings", en: "Settings" },
  "set.locked": {
    my: "🔒 Settings ကို Admin view မှာပဲ ပြင်လို့ ရပါတယ် — Roles မှာ settings.access permission ဖွင့်ထားတဲ့ login နဲ့ ဝင်ပါ။",
    en: "🔒 Settings can only be changed with a login that holds the settings.access permission (the Admin role always does).",
  },
  "set.business": { my: "Business Settings — ဆိုင် အချက်အလက်", en: "Business Settings" },
  "set.bizName": { my: "ဆိုင်နာမည်", en: "Shop name" },
  "set.bizAddress": { my: "လိပ်စာ", en: "Address" },
  "set.bizPhone": { my: "ဖုန်းနံပါတ်", en: "Phone" },
  "set.bizHours": { my: "ဖွင့်ချိန်", en: "Opening hours" },
  "set.logo": { my: "ဆိုင် Logo", en: "Shop logo" },
  "set.logoAdd": { my: "Logo ထည့်ရန် နှိပ်ပါ (Camera / Gallery)", en: "Tap to add a logo (camera / gallery)" },
  "set.logoChange": { my: "Logo ပြောင်းမယ်", en: "Change logo" },
  "set.logoRemove": { my: "Logo ဖယ်မယ်", en: "Remove logo" },
  "set.logoAlt": { my: "ဆိုင် logo", en: "Shop logo" },
  "set.saved": { my: "သိမ်းပြီးပါပြီ ✓", en: "Saved ✓" },
  "set.locations": { my: "Business Locations — နေရာများ", en: "Business Locations" },
  // {count} / {names} are filled from the live registry in
  // SettingsScreen (LocationsSection) so the note always matches
  // the table below it.
  "set.locationsNote": {
    my: "အခု location {count} ခု ရှိပါတယ် — {names}။ နောက်ထပ် လိုအပ်ရင် ဒီနေရာကနေပဲ အသစ် ထည့်လို့ ရပါတယ်။",
    en: "There are {count} locations now — {names}. Add more here whenever they are needed.",
  },
  "set.locName": { my: "Location နာမည်", en: "Location name" },
  "set.locKind": { my: "အမျိုးအစား", en: "Type" },
  "set.kindSale": { my: "Sell လို့ရ (အရောင်း ဆိုင်)", en: "Can sell (sales counter)" },
  "set.kindStock": { my: "Stock ပဲ (ဂိုဒေါင် လို)", en: "Stock only (warehouse-style)" },
  "set.locLayout": { my: "Invoice ပုံစံ", en: "Invoice layout" },
  "set.layoutRetail": { my: "Retail ပုံစံ (thermal)", en: "Retail layout (thermal)" },
  "set.layoutWholesale": { my: "Wholesale ပုံစံ (A5)", en: "Wholesale layout (A5)" },
  "set.locStock": { my: "Stock လက်ကျန်", en: "Stock on hand" },
  "set.locSales": { my: "ဘောင်ချာ", en: "Vouchers" },
  "set.locBuiltin": { my: "အခြေခံ", en: "Built-in" },
  "set.locInactive": { my: "ပိတ်ထားတယ်", en: "Inactive" },
  "set.locActive": { my: "ဖွင့်ထားတယ်", en: "Active" },
  "set.locAdd": { my: "+ Location အသစ် ထည့်မယ်", en: "+ Add location" },
  "set.locEdit": { my: "ပြင်မယ်", en: "Edit" },
  "set.locErrName": { my: "Location နာမည် ထည့်ပါ", en: "Enter a location name" },
  "set.invoice": { my: "Invoice Settings — ဘောင်ချာ ပုံစံ", en: "Invoice Settings" },
  "set.invoiceNote": {
    my: "Location တစ်ခုချင်းစီအတွက် invoice ပုံစံ ရွေးထားပါ — ဘောင်ချာ print ထုတ်ရင် အဲ့ဒီ sale ရဲ့ location ပုံစံနဲ့ အလိုအလျောက် ထွက်ပါမယ်။ Wholesale ပုံစံဆို A5 size၊ Retail ပုံစံဆို thermal (80mm) ပါ။ Discount က % နဲ့ လျော့ရင် % နဲ့ ပြပြီး fixed နဲ့ လျော့ရင် % မပြပါ။ Remark က Wholesale / Retail သပ်သပ်စီ ရှိပြီး ဘောင်ချာက သူ့ layout ရဲ့ remark ကို အလိုအလျောက် ပါသွားပါမယ်။",
    en: "Pick an invoice layout per location — a voucher prints automatically with the layout of the sale's own location. Wholesale layout = A5 size; Retail layout = thermal (80mm). A % discount prints with its %, a fixed discount without. Wholesale and Retail each have their own remark, and a voucher automatically carries its layout's remark.",
  },
  "set.footer": { my: "Receipt အောက်ဆုံး စာသား (Footer)", en: "Receipt footer text" },
  "set.wholesaleRemark": {
    my: "Wholesale remark — A5 ဘောင်ချာ အောက်မှာ ပါမယ့်စာ",
    en: "Wholesale remark — prints at the foot of the A5 voucher",
  },
  "set.retailRemark": {
    my: "Retail remark — thermal ဘောင်ချာ အောက်မှာ ပါမယ့်စာ",
    en: "Retail remark — prints at the foot of the thermal voucher",
  },
  "set.voucherFormat": { my: "Voucher နံပါတ် ပုံစံ", en: "Voucher number format" },
  "set.voucherFormatNote": {
    my: "50000 က စပြီး ဆက်တိုက် တက်သွားပါတယ် — နှစ်ကူးရင် နှစ်ပဲ ပြောင်းပြီး နံပါတ် ဆက်တက်ပါတယ်၊ ပြန်မစပါ။ Void/delete လုပ်လည်း နံပါတ် ထပ်မသုံးပါ။",
    en: "Starts at 50000 and climbs continuously — at the year turn only the year changes, the number keeps climbing and never resets. A voided or deleted voucher's number is never reused.",
  },
  "set.printers": { my: "Receipt Printers — Printer", en: "Receipt Printers" },
  "set.paper": { my: "Retail thermal စက္ကူ အရွယ် (Paper size) — Wholesale က A5 အလိုအလျောက်", en: "Retail thermal paper size — Wholesale prints A5 automatically" },
  "set.shipping": { my: "Shipping Methods — ပို့တဲ့နည်းများ", en: "Shipping Methods" },
  "set.shippingNote": {
    my: "Sell screen ရဲ့ Shipping Details dropdown မှာ ပြမယ့် list ပါ — COLLECTION (ဆိုင်လာယူ) က default ပါ။ နာမည်ပြောင်း/ဖျက်လိုက်လည်း ဘောင်ချာအဟောင်းတွေမှာ မူရင်းအတိုင်း ကျန်ပါမယ်။",
    en: "The list shown in the Sell screen's Shipping Details dropdown — COLLECTION (shop pickup) is the default. Renaming or removing a method never rewrites old vouchers.",
  },
  "set.shippingAdd": { my: "+ ပို့တဲ့နည်း အသစ် ထည့်မယ်", en: "+ Add shipping method" },
  "set.shippingRemove": { my: "ဖျက်မယ်", en: "Remove" },
  "set.paymentMethods": { my: "Payment Methods — ငွေပေးချေနည်းများ", en: "Payment Methods" },
  "set.paymentMethodsNote": {
    my: "ငွေမှတ်တိုင်း (Sell screen, Sale / Purchase payment, Supplier Pay Due, Expense) ရွေးရမယ့် list ပါ။ နာမည်ပြောင်းလိုက်ရင် မှတ်တမ်းအဟောင်းတွေမှာပါ နာမည်အသစ် ပြပါမယ်။ ဖျောက်ထားရင် ရွေးတဲ့နေရာတွေမှာ မပြတော့ပေမဲ့ မှတ်တမ်းအဟောင်းတွေမှာ ဆက်ပြပါမယ်။",
    en: "The list picked from wherever money is recorded (Sell screen, sale / purchase payments, supplier Pay Due, expenses). Renaming changes the label everywhere, including old records. Hiding removes a method from the pickers while old records keep showing it.",
  },
  "set.paymentMethodAdd": { my: "+ နည်းလမ်း အသစ် ထည့်မယ်", en: "+ Add payment method" },
  "set.paymentMethodHide": { my: "ဖျောက်မယ်", en: "Hide" },
  "set.paymentMethodShow": { my: "ပြန်ပြမယ်", en: "Show" },
  "set.paymentMethodHidden": { my: "ဖျောက်ထားတယ်", en: "Hidden" },
  "set.paymentMethodErrEmpty": {
    my: "နည်းလမ်း နာမည် အလွတ် ထားလို့ မရပါ — ဖြည့်ပေးပါ",
    en: "Payment method names cannot be blank — fill them in",
  },
  "set.paymentMethodErrVisible": {
    my: "Payment method အနည်းဆုံး ၁ ခု ပြထားရပါမယ် — အကုန် ဖျောက်လို့ မရပါ",
    en: "At least one payment method must stay visible",
  },
  "set.aiPayment": {
    my: "AI Payment Check — Banking ငွေဝင် AI တိုက်စစ်မှု",
    en: "AI Payment Check",
  },
  "set.aiPaymentNote": {
    my: "Due ဘောင်ချာကို Banking (KBZPay / CB Pay / AYA Pay / Bank Transfer) နဲ့ Paid လုပ်တဲ့အခါ customer screenshot + bank statement ပုံ ၂ ပုံ attach လိုက်ရင် AI က ပမာဏ၊ လက်ခံသူနာမည်၊ statement စာကြောင်းနဲ့ သုံးပြီးသားပုံ ဟုတ်/မဟုတ် တိုက်စစ်ပေးမယ်။ အစိမ်းဆို ကိုက်တယ်၊ အနီဆို မကိုက်/သုံးပြီးသား — ဒါပေမယ့် Paid လုပ်လို့တော့ ရတယ်၊ သတိပေးချက်နဲ့ လုပ်တဲ့သူ မှတ်တမ်းထဲ ကျန်မယ်။ AI က Paid အလိုအလျောက် မလုပ်ပါ — Account ကပဲ နှိပ်ရမယ်။ Cash က မစစ်ပါ။ ပိတ်ထားရင် AI လုံးဝ မခေါ်ပါ၊ credit မကုန်ပါ။",
    en: "When a Due voucher is paid by Banking (KBZPay / CB Pay / AYA Pay / Bank Transfer), attaching the customer screenshot + bank statement photo lets AI cross-check amount, receiver name, the statement line, and reused evidence. Green = match, red = mismatch/duplicate — saving past red is allowed and the warning + who proceeded stay on record. AI never marks Paid by itself. Cash is not checked. OFF = no AI call, no credit.",
  },
  "set.aiPaymentOn": { my: "ဖွင့်ထားတယ် (ON)", en: "On" },
  "set.aiPaymentOff": { my: "ပိတ်ထားတယ် (OFF)", en: "Off" },
  "set.aiPaymentTurnOn": { my: "ဖွင့်မယ်", en: "Turn on" },
  "set.aiPaymentTurnOff": { my: "ပိတ်မယ်", en: "Turn off" },
  "set.aiPaymentKeyOn": {
    my: "API key ထည့်ထားပြီး — AI စစ်လို့ ရပါပြီ။ ပုံ ၂ ပုံက Anthropic (Claude) ဆီ ပို့ရတာမို့ customer နာမည်/ပမာဏ ပါသွားမယ်။",
    en: "API key is set — AI checks can run. The two photos go to Anthropic (Claude), so customer name/amount leave the server.",
  },
  "set.aiPaymentKeyOff": {
    my: "API key မထည့်ရသေးဘူး — server (Render) မှာ ANTHROPIC_API_KEY ထည့်ပြီးမှ AI စစ်လို့ ရပါမယ်။ အခုတော့ ကိုယ်တိုင် တိုက်စစ်တဲ့ ပုံစံပဲ အလုပ်လုပ်မယ်။",
    en: "No API key yet — set ANTHROPIC_API_KEY on the server (Render) to enable AI checks. Until then, manual checking only.",
  },
  "set.aiPaymentReceivers": {
    my: "ဆိုင်ရဲ့ လက်ခံသူနာမည်များ (screenshot ထဲက လက်ခံသူ ဒီစာရင်းနဲ့ ကိုက်ရမယ်)",
    en: "Shop receiver names (the screenshot receiver must match one)",
  },
  "set.aiPaymentReceiverAdd": { my: "+ နာမည် ထပ်ထည့်မယ်", en: "+ Add name" },
  "set.aiPaymentReceiverRemove": { my: "ဖယ်မယ်", en: "Remove" },
  "set.aiPaymentErrEmpty": {
    my: "လက်ခံသူ နာမည် အနည်းဆုံး တစ်ခု ပါရပါမယ် — အလွတ်တွေ ဖြည့်ပါ / ဖယ်ပါ",
    en: "At least one receiver name is required — fill in or remove blank rows",
  },
  "set.pages": { my: "Messenger Pages — Page စာရင်း", en: "Messenger Pages" },
  "set.pagesNote": {
    my: "Sell screen မှာ Source ကို Messenger ရွေးရင် ပြမယ့် Page list ပါ။ နာမည်ပြောင်း/ဖျက်လိုက်လည်း ဘောင်ချာအဟောင်းတွေမှာ မူရင်းအတိုင်း ကျန်ပါမယ်။",
    en: "The Page list shown on the Sell screen when a voucher's Source is Messenger. Renaming or removing a Page never rewrites old vouchers.",
  },
  "set.pagesAdd": { my: "+ Page အသစ် ထည့်မယ်", en: "+ Add Page" },
  "set.pagesRemove": { my: "ဖျက်မယ်", en: "Remove" },
  "set.pagesErrEmpty": {
    my: "Page အနည်းဆုံး တစ်ခု ပါရပါမယ် — အလွတ်တွေ ဖြည့်ပါ / ဖယ်ပါ",
    en: "At least one Page is required — fill in or remove blank rows",
  },
  "set.shippingErrEmpty": {
    my: "ပို့တဲ့နည်း အနည်းဆုံး တစ်ခု ပါရပါမယ် — အလွတ်တွေ ဖြည့်ပါ / ဖယ်ပါ",
    en: "At least one shipping method is required — fill in or remove blank rows",
  },
  "set.testPrint": { my: "🖨 Test Print စမ်းထုတ်မယ်", en: "🖨 Test print" },
  "set.testNote": {
    my: "Thermal printer ချိတ်ထားရင် Test Print နဲ့ စမ်းထုတ်ကြည့်ပါ — printer မရှိရင် browser print / PDF နဲ့ မြင်ရပါမယ်။",
    en: "With a thermal printer connected, try a test print — without one it shows in the browser print / PDF preview.",
  },
  "set.testTitle": { my: "Test Print — စမ်း ဘောင်ချာ", en: "Test print" },
  "set.websiteSync": { my: "Website ချိတ်ဆက်မှု", en: "Website connection" },
  "set.websiteSyncNote": {
    my: "ပိတ်ထားရင် ဘာမှ မပို့ဘူး၊ website order လည်း မဆွဲဘူး — website က အခုလို သီးသန့် အလုပ်လုပ်နေမယ်။ ဖွင့်ထားရင် ပစ္စည်းဈေး၊ Retail stock ရှိမရှိ၊ Paused အခြေအနေကို website ကို ပို့ပေးမယ်၊ POS မှာ အသစ်သွင်းတဲ့ ပစ္စည်းလည်း website မှာ အလိုအလျောက် ပေါ်လာမယ်၊ website order တွေလည်း POS queue ထဲ ဝင်လာမယ် (အရောင်းစာရင်း → Website Orders၊ staff က screenshot စစ်ပြီး အတည်ပြုမှ voucher ဖြတ်မယ်)။",
    en: "When OFF, nothing is sent and website orders are never polled — the website works standalone exactly as today. When ON, product price, Retail in-stock and Paused state are pushed to the website, a product newly added in the POS appears on the website automatically, and website orders arrive in the POS queue (Sales → Website Orders; staff check the screenshot and confirm before any voucher is cut).",
  },
  "set.websiteSyncOn": { my: "ဖွင့်ထားတယ်", en: "On" },
  "set.websiteSyncOff": { my: "ပိတ်ထားတယ်", en: "Off" },
  "set.websiteSyncUrl": { my: "Website URL", en: "Website URL" },
  "set.websiteSyncUrlNote": {
    my: "Sync ပို့မယ့် website လိပ်စာ (ဥပမာ https://www.beautyandmemm.com)။ အလွတ်ထားရင် ဘာမှ မပို့ဘူး။",
    en: "The website address sync sends to (e.g. https://www.beautyandmemm.com). Leave empty to send nothing.",
  },
  "set.websiteSyncUrlEnv": {
    my: "Server env (WEBSITE_SYNC_URL) က သတ်မှတ်ထားလို့ ဒီနေရာက URL ကို မသုံးပါ။",
    en: "Set by the server env (WEBSITE_SYNC_URL), so the URL here is not used.",
  },
  "set.websiteSyncNow": { my: "အခု Sync လုပ်မယ်", en: "Sync now" },
  "set.websiteSyncNowNote": {
    my: "ပစ္စည်းအားလုံးရဲ့ ဈေး / Retail stock / Paused ကို website ကို အကုန် ပြန်ပို့မယ်။",
    en: "Re-send every product's price / Retail stock / Paused state to the website.",
  },
  "set.websiteSyncPending": { my: "ပို့ရန် ကျန်နေတာ", en: "Waiting to send" },
  "set.websiteSyncLog": { my: "Sync မှတ်တမ်း", en: "Sync log" },
  "set.websiteSyncLogEmpty": {
    my: "Sync မှတ်တမ်း မရှိသေးပါ။",
    en: "No sync log yet.",
  },
  "set.websiteSyncCreated": { my: "အသစ် ဖန်တီးပြီး", en: "Created" },
  "set.websiteSyncUpdated": { my: "ပို့ပြီး", en: "Updated" },
  "set.websiteSyncSkipped": { my: "ကျော်သွား", en: "Skipped" },
  "set.websiteSyncFailed": { my: "မအောင်မြင်", en: "Failed" },
  "set.websiteSyncInStock": { my: "Retail stock ရှိ", en: "In stock (Retail)" },
  "set.websiteSyncOutStock": { my: "Retail stock မရှိ", en: "Out of stock (Retail)" },
  "set.websiteSyncPaused": { my: "Paused", en: "Paused" },
  "set.muse": { my: "Muse Connection", en: "Muse Connection" },
  "set.museNote": {
    my: "Muse ကို POS report ဖတ်ခွင့်ပေးတာ (read-only — ကြည့်ရုံပဲ၊ ဘာမှ ပြင်/ဖျက် မရပါ)။ Pyae က chat မှာ report တောင်းမှ Muse က လာဖတ်မယ် — အလိုအလျောက် ဘာမှ မပို့ပါ။ ပိတ်ထားရင် token မှန်နေလည်း ဘာမှ ဖတ်မရပါ။",
    en: "Lets Muse read POS reports (read-only — it can look, never change or delete anything). Muse reads only when you ask for a report in chat — nothing is sent automatically. While OFF, nothing can be read even with the right token.",
  },
  "set.museOn": { my: "ဖွင့်ထားတယ်", en: "On" },
  "set.museOff": { my: "ပိတ်ထားတယ်", en: "Off" },
  "set.museTokenNone": {
    my: "Token မရှိသေးပါ — Generate နှိပ်ပြီး Muse ကို ပေးပါ။",
    en: "No token yet — tap Generate and give it to Muse.",
  },
  "set.museTokenExists": {
    my: "Token ရှိပြီးသား (လုံခြုံရေးအတွက် ပြန်မပြပါ)",
    en: "A token exists (never shown again, for safety)",
  },
  "set.museTokenCreated": { my: "ထုတ်ထားတာ", en: "Generated" },
  "set.museGenerate": { my: "Token ထုတ်မယ်", en: "Generate token" },
  "set.museRegenerate": { my: "Token အသစ် လဲမယ်", en: "Regenerate token" },
  "set.museRegenerateConfirm": {
    my: "Token အဟောင်း ချက်ချင်း သုံးမရတော့ပါ — Muse ကို အသစ် ပြန်ပေးရမယ်။ သေချာလား?",
    en: "The old token stops working immediately — Muse will need the new one. Sure?",
  },
  "set.museRevoke": { my: "Token ဖျက်မယ် (Revoke)", en: "Revoke token" },
  "set.museRevokeConfirm": {
    my: "Muse report ဖတ်လို့ မရတော့ပါ။ သေချာလား?",
    en: "Muse will no longer be able to read reports. Sure?",
  },
  "set.museTokenOnce": {
    my: "ဒီ token ကို အခု Copy ယူထားပါ — ဒီတစ်ခါပဲ ပြတာပါ၊ နောက်ပြန်ကြည့်လို့ မရပါ။ Muse ကို chat မှာ ပေးလိုက်ပါ။",
    en: "Copy this token now — it is shown only this once and can never be viewed again. Give it to Muse in chat.",
  },
  "set.museCopy": { my: "Copy ယူမယ်", en: "Copy" },
  "set.museCopied": { my: "Copy ယူပြီး ✓", en: "Copied ✓" },
  "set.museCopyFail": {
    my: "Copy မရပါ — token ကို နှိပ်ပြီး ကိုယ်တိုင် ရွေးယူပါ။",
    en: "Copy failed — tap the token and select it manually.",
  },
  "set.museTokenDone": { my: "ယူပြီးပြီ၊ ဖျောက်မယ်", en: "Done, hide it" },
  "set.museLastUsed": { my: "နောက်ဆုံး ဖတ်သွားတာ", en: "Last read by Muse" },
  "set.museNeverUsed": { my: "မဖတ်ရသေးပါ", en: "Never read yet" },
  "set.museRecent": { my: "နောက်ဆုံး ဖတ်မှတ်တမ်း", en: "Recent reads" },
};

type LangCtx = {
  lang: Lang;
  setLang: (l: Lang) => void;
  toggleLang: () => void;
  t: (key: string) => string;
};

const Ctx = createContext<LangCtx>({
  lang: "my",
  setLang: () => {},
  toggleLang: () => {},
  t: (key) => STRINGS[key]?.my ?? key,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem(STORAGE_KEY, l);
    } catch {
      // Private mode / storage full: the switch still works this session.
    }
  }, []);
  const toggleLang = useCallback(() => {
    setLang(lang === "my" ? "en" : "my");
  }, [lang, setLang]);
  const t = useCallback(
    (key: string) => {
      const e = STRINGS[key];
      return e ? e[lang] : key;
    },
    [lang],
  );
  return (
    <Ctx.Provider value={{ lang, setLang, toggleLang, t }}>{children}</Ctx.Provider>
  );
}

export function useLang(): LangCtx {
  return useContext(Ctx);
}

/** The မြန်မာ / English toggle for the header. Two compact pills; the
 * active language is filled. */
export function LanguageToggle() {
  const { lang, setLang, t } = useLang();
  return (
    <div
      className="flex rounded-full bg-[var(--surface-alt)] p-0.5"
      role="group"
      aria-label={t("lang.toggleAria")}
    >
      {(
        [
          ["my", "မြန်မာ"],
          ["en", "EN"],
        ] as [Lang, string][]
      ).map(([l, label]) => (
        <button
          key={l}
          type="button"
          onClick={() => setLang(l)}
          aria-pressed={lang === l}
          className={`rounded-full px-2.5 py-1 text-xs font-bold ${
            lang === l
              ? "bg-[var(--accent)] text-[var(--accent-ink)]"
              : "text-[var(--dim)]"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
