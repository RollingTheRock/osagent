// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * OS Icon Component
 *
 * Dynamically matches OS name/type to SVG icons.
 * Inspired by xpipe's OsLogoComp icon matching strategy.
 *
 * Matching priority:
 * 1. Direct string inclusion match on osName
 * 2. Whitespace-stripped match on osName
 * 3. Fallback to osType (macOS / Windows / Linux)
 */

import React, { useMemo } from 'react';
import { cn } from '@/lib/utils';

// ============================================================================
// Icon mapping - keys are lowercase, match against lowercased osName
// ============================================================================

const OS_ICON_MAP: Record<string, string> = {
  ubuntu: 'ubuntu.svg',
  debian: 'debian.svg',
  fedora: 'fedora.svg',
  rocky: 'rocky.svg',
  'rocky linux': 'rocky.svg',
  centos: 'centos.svg',
  alpine: 'alpine.svg',
  arch: 'arch.svg',
  manjaro: 'manjaro.svg',
  mint: 'mint.svg',
  kali: 'kali.svg',
  kubuntu: 'kubuntu.svg',
  redhat: 'redhat.svg',
  'red hat': 'redhat.svg',
  suse: 'suse.svg',
  opensuse: 'suse.svg',
  nixos: 'nixos.svg',
  gentoo: 'gentoo.svg',
  freebsd: 'freebsd.svg',
  openbsd: 'openbsd.svg',
  netbsd: 'netbsd.svg',
  solaris: 'solaris.svg',
  illumos: 'illumos.svg',
  aix: 'aix.svg',
  android: 'android.svg',
  alma: 'alma.svg',
  amazon: 'amazon.svg',
  cachy: 'cachy.svg',
  elementary: 'elementary.svg',
  endeavour: 'endeavour.svg',
  garuda: 'garuda.svg',
  pop: 'pop.svg',
  zorin: 'zorin.svg',
  hpux: 'hp-ux.svg',
  'hp-ux': 'hp-ux.svg',
  unix: 'unix.svg',
  windows: 'windows.svg',
  macos: 'macos.svg',
  'mac os': 'macos.svg',
  linux: 'linux.svg',
};

// ============================================================================
// Helpers
// ============================================================================

function resolveOsIcon(osName?: string, osType?: string): string {
  if (!osName) {
    return fallbackIcon(osType);
  }

  const lower = osName.toLowerCase();
  const noSpace = lower.replace(/\s+/g, '');

  // Direct match
  for (const [key, svg] of Object.entries(OS_ICON_MAP)) {
    if (lower.includes(key)) return svg;
  }

  // Whitespace-stripped match
  for (const [key, svg] of Object.entries(OS_ICON_MAP)) {
    const keyNoSpace = key.replace(/\s+/g, '');
    if (noSpace.includes(keyNoSpace)) return svg;
  }

  return fallbackIcon(osType);
}

function fallbackIcon(osType?: string): string {
  const t = osType?.toLowerCase() || '';
  if (t === 'macos' || t === 'darwin') return 'macos.svg';
  if (t === 'windows') return 'windows.svg';
  return 'linux.svg';
}

// ============================================================================
// Component
// ============================================================================

interface OsIconProps {
  osName?: string;
  osType?: string;
  size?: number;
  className?: string;
}

export const OsIcon: React.FC<OsIconProps> = ({
  osName,
  osType,
  size = 24,
  className,
}) => {
  const iconPath = useMemo(() => {
    const svg = resolveOsIcon(osName, osType);
    return `/os-icons/${svg}`;
  }, [osName, osType]);

  return (
    <img
      src={iconPath}
      alt={osName || osType || 'OS'}
      width={size}
      height={size}
      className={cn('shrink-0 object-contain', className)}
      draggable={false}
    />
  );
};

export default OsIcon;
