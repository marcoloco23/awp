"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion } from "motion/react";
import {
  Telescope,
  LayoutDashboard,
  FolderKanban,
  Shield,
  BookOpen,
  FileText,
  Brain,
  FlaskConical,
  RefreshCw,
  Activity,
  Network,
  ShieldCheck,
  ShieldHalf,
} from "lucide-react";

const navItems = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/approvals", label: "Human oversight", icon: ShieldCheck },
  { href: "/gate", label: "Gate", icon: ShieldHalf },
  { href: "/org", label: "Organizations", icon: Network },
  { href: "/projects", label: "Projects", icon: FolderKanban },
  { href: "/reputation", label: "Reputation", icon: Shield },
  { href: "/artifacts", label: "Artifacts", icon: BookOpen },
  { href: "/contracts", label: "Contracts", icon: FileText },
  { href: "/memory", label: "Memory", icon: Brain },
];

const federationItems = [
  { href: "/sync", label: "Federation", icon: RefreshCw },
];

const societyItems = [
  { href: "/observatory", label: "Observatory", icon: Telescope },
  { href: "/experiments", label: "Experiments", icon: FlaskConical },
];

export function Sidebar() {
  const pathname = usePathname();

  return (
    <>
    <select aria-label="Dashboard navigation" className="md:hidden fixed left-3 top-3 z-50 p-1 bg-[var(--surface-2)] rounded" value={pathname} onChange={event=>location.assign(event.target.value)}>
      <option value={pathname} disabled>Menu</option>
      {[...navItems,...societyItems,...federationItems].filter(item=>item.href!==pathname).map(item=><option key={item.href} value={item.href}>{item.label}</option>)}
    </select>
    <aside
      className="fixed left-0 top-0 bottom-0 z-40 hidden md:flex flex-col border-r border-[var(--border)]"
      style={{
        width: "var(--sidebar-width)",
        background: "var(--surface-1)",
      }}
    >
      {/* Logo Area */}
      <div className="flex items-center gap-3 px-5 h-14 border-b border-[var(--border)] glow-line">
        <div className="flex items-center justify-center w-7 h-7 rounded-md bg-[var(--accent)] text-white font-bold text-xs">
          AW
        </div>
        <div>
          <div className="text-sm font-semibold text-[var(--text-primary)] tracking-tight">
            AWP Dashboard
          </div>
          <div className="text-[10px] font-mono text-[var(--text-muted)] tracking-wider uppercase">
            Governance
          </div>
        </div>
      </div>

      {/* Navigation */}
      <nav aria-label="Main navigation" className="flex-1 py-3 px-3 space-y-0.5 overflow-y-auto">
        <div className="text-[10px] font-mono text-[var(--text-muted)] tracking-wider uppercase px-2.5 py-2">
          Workspace
        </div>
        {navItems.map(({ href, label, icon: Icon }, i) => {
          const isActive = href === "/" ? pathname === "/" : pathname.startsWith(href);
          return (
            <motion.div
              key={href}
              initial={{ opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.3, delay: 0.05 + i * 0.05, ease: "easeOut" }}
            >
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={`
                  flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-all
                  ${
                    isActive
                      ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]"
                  }
                `}
              >
                <Icon size={16} strokeWidth={isActive ? 2 : 1.5} />
                {label}
                {isActive && (
                  <motion.div
                    layoutId="sidebar-indicator"
                    className="ml-auto w-1.5 h-1.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_var(--accent)]"
                    transition={{ type: "spring", stiffness: 350, damping: 30 }}
                  />
                )}
              </Link>
            </motion.div>
          );
        })}

        <div className="text-[10px] font-mono text-[var(--text-muted)] tracking-wider uppercase px-2.5 py-2 mt-3">
          Federation
        </div>
        {federationItems.map(({ href, label, icon: Icon }, i) => {
          const isActive = pathname.startsWith(href);
          return (
            <motion.div
              key={href}
              initial={{ opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.3, delay: 0.35 + i * 0.05, ease: "easeOut" }}
            >
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={`
                  flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-all
                  ${
                    isActive
                      ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]"
                  }
                `}
              >
                <Icon size={16} strokeWidth={isActive ? 2 : 1.5} />
                {label}
                {isActive && (
                  <motion.div
                    layoutId="sidebar-indicator"
                    className="ml-auto w-1.5 h-1.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_var(--accent)]"
                    transition={{ type: "spring", stiffness: 350, damping: 30 }}
                  />
                )}
              </Link>
            </motion.div>
          );
        })}

        <div className="text-[10px] font-mono text-[var(--text-muted)] tracking-wider uppercase px-2.5 py-2 mt-3">
          Societies
        </div>
        {societyItems.map(({ href, label, icon: Icon }, i) => {
          const isActive = pathname.startsWith(href);
          return (
            <motion.div
              key={href}
              initial={{ opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.3, delay: 0.35 + i * 0.05, ease: "easeOut" }}
            >
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={`
                  flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-all
                  ${
                    isActive
                      ? "bg-[var(--accent-glow-strong)] text-[var(--accent)] font-medium"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]"
                  }
                `}
              >
                <Icon size={16} strokeWidth={isActive ? 2 : 1.5} />
                {label}
                {isActive && (
                  <motion.div
                    layoutId="sidebar-indicator"
                    className="ml-auto w-1.5 h-1.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_var(--accent)]"
                    transition={{ type: "spring", stiffness: 350, damping: 30 }}
                  />
                )}
              </Link>
            </motion.div>
          );
        })}
      </nav>

      {/* Status Indicator */}
      <div className="px-4 py-3 border-t border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Activity size={12} className="text-[var(--success)]" />
          <span className="text-[10px] font-mono text-[var(--text-muted)] tracking-wider uppercase">
            {pathname === "/approvals" ? "Decisions enabled" : "Workspace"}
          </span>
        </div>
      </div>
    </aside></>
  );
}
