import Link from "next/link";
import { getT } from "@/lib/i18n/server";
import { LangSwitch } from "./I18n";
import { Logo } from "./ui";

export async function SiteHeader() {
  const { t } = await getT();
  return (
    <>
    <p role="note" className="border-b border-line bg-sawdust px-4 py-2 text-center text-sm">
      {t("site.portfolioBanner")}{" "}
      <a className="underline" href="https://omkarkhadilkar.dev/work/werkbank/">{t("site.portfolioBannerLink")}</a>
    </p>
    <header className="mx-auto flex max-w-6xl items-center justify-between px-4 py-5">
      <Link href="/"><Logo className="text-walnut" /></Link>
      <nav className="flex items-center gap-1 whitespace-nowrap text-sm sm:gap-4">
        <Link href="/pricing" className="rounded px-2 py-1 hover:bg-sawdust">{t("site.pricing")}</Link>
        <Link href="/login" className="rounded px-2 py-1 hover:bg-sawdust">{t("site.signIn")}</Link>
        <LangSwitch />
        <Link href="/signup" className="btn btn-ghost hidden sm:inline-flex">{t("site.startTrial")}</Link>
      </nav>
    </header>
    </>
  );
}

export async function SiteFooter() {
  const { t } = await getT();
  return (
    <footer className="mx-auto max-w-6xl px-4 py-10 text-sm text-muted">
      <div className="flex flex-col justify-between gap-2 border-t border-line pt-6 sm:flex-row">
        <span>{t("site.footerCredit")}</span>
        <span>
          <a className="underline" href="https://github.com/omkar-k0/werkbank-demo">{t("site.footerSource")}</a>
        </span>
      </div>
    </footer>
  );
}
