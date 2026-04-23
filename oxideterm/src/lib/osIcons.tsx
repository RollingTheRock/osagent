// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

// src/lib/osIcons.tsx
// OS 类型图标系统，参考 xpipe 设计
// 支持 Linux 发行版检测和动态图标映射

import {
  Terminal,
  Monitor,
  Laptop,
  Server,
  Cpu,
  HardDrive,
  type LucideIcon,
} from 'lucide-react';
import { cn } from './utils';

// ═══════════════════════════════════════════════════════════════════════════
// OS 类型定义（与后端 RemoteEnvInfo.osType 对应）
// ═══════════════════════════════════════════════════════════════════════════

export type OsType = 
  | 'Linux'
  | 'macOS'
  | 'Windows'
  | 'Windows_MinGW'
  | 'Windows_MSYS'
  | 'Windows_Cygwin'
  | 'FreeBSD'
  | 'Unknown';

// Linux 发行版类型（从 osName 解析）
export type LinuxDistro =
  | 'ubuntu'
  | 'debian'
  | 'centos'
  | 'rhel'
  | 'fedora'
  | 'alpine'
  | 'arch'
  | 'manjaro'
  | 'opensuse'
  | 'sles'
  | 'amazon'
  | 'rocky'
  | 'alma'
  | 'generic';

// ═══════════════════════════════════════════════════════════════════════════
// OS 图标配置
// ═══════════════════════════════════════════════════════════════════════════

interface OsIconConfig {
  icon: LucideIcon;
  color: string;
  bgColor: string;
  label: string;
}

// 基础 OS 类型图标映射
const OS_TYPE_ICONS: Record<OsType | 'default', OsIconConfig> = {
  Linux: {
    icon: Terminal,
    color: 'text-emerald-500',
    bgColor: 'bg-emerald-500/10',
    label: 'Linux',
  },
  macOS: {
    icon: Laptop,
    color: 'text-slate-400',
    bgColor: 'bg-slate-400/10',
    label: 'macOS',
  },
  Windows: {
    icon: Monitor,
    color: 'text-blue-500',
    bgColor: 'bg-blue-500/10',
    label: 'Windows',
  },
  Windows_MinGW: {
    icon: Monitor,
    color: 'text-blue-400',
    bgColor: 'bg-blue-400/10',
    label: 'MinGW',
  },
  Windows_MSYS: {
    icon: Monitor,
    color: 'text-blue-400',
    bgColor: 'bg-blue-400/10',
    label: 'MSYS2',
  },
  Windows_Cygwin: {
    icon: Monitor,
    color: 'text-teal-500',
    bgColor: 'bg-teal-500/10',
    label: 'Cygwin',
  },
  FreeBSD: {
    icon: Server,
    color: 'text-red-500',
    bgColor: 'bg-red-500/10',
    label: 'FreeBSD',
  },
  Unknown: {
    icon: HardDrive,
    color: 'text-theme-text-muted',
    bgColor: 'bg-theme-text-muted/10',
    label: 'Unknown',
  },
  default: {
    icon: Server,
    color: 'text-theme-text-muted',
    bgColor: 'bg-theme-text-muted/10',
    label: 'Server',
  },
};

// Linux 发行版颜色映射（参考 xpipe 配色）
const DISTRO_COLORS: Record<LinuxDistro, { color: string; bgColor: string; label: string }> = {
  ubuntu: { color: 'text-orange-500', bgColor: 'bg-orange-500/10', label: 'Ubuntu' },
  debian: { color: 'text-red-500', bgColor: 'bg-red-500/10', label: 'Debian' },
  centos: { color: 'text-purple-500', bgColor: 'bg-purple-500/10', label: 'CentOS' },
  rhel: { color: 'text-red-600', bgColor: 'bg-red-600/10', label: 'RHEL' },
  fedora: { color: 'text-blue-500', bgColor: 'bg-blue-500/10', label: 'Fedora' },
  alpine: { color: 'text-blue-400', bgColor: 'bg-blue-400/10', label: 'Alpine' },
  arch: { color: 'text-cyan-500', bgColor: 'bg-cyan-500/10', label: 'Arch' },
  manjaro: { color: 'text-green-500', bgColor: 'bg-green-500/10', label: 'Manjaro' },
  opensuse: { color: 'text-green-400', bgColor: 'bg-green-400/10', label: 'openSUSE' },
  sles: { color: 'text-green-600', bgColor: 'bg-green-600/10', label: 'SLES' },
  amazon: { color: 'text-yellow-500', bgColor: 'bg-yellow-500/10', label: 'Amazon Linux' },
  rocky: { color: 'text-green-500', bgColor: 'bg-green-500/10', label: 'Rocky Linux' },
  alma: { color: 'text-blue-600', bgColor: 'bg-blue-600/10', label: 'AlmaLinux' },
  generic: { color: 'text-emerald-500', bgColor: 'bg-emerald-500/10', label: 'Linux' },
};

// ═══════════════════════════════════════════════════════════════════════════
// 发行版检测函数（参考 xpipe 的模糊匹配）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 从 osName 检测 Linux 发行版
 * @param osName 操作系统名称（如 "Ubuntu 22.04.3 LTS"）
 * @returns 发行版类型
 */
export function detectLinuxDistro(osName?: string): LinuxDistro {
  if (!osName) return 'generic';
  
  const name = osName.toLowerCase();
  
  // 按优先级顺序匹配
  if (name.includes('ubuntu')) return 'ubuntu';
  if (name.includes('debian')) return 'debian';
  if (name.includes('rocky')) return 'rocky';
  if (name.includes('alma')) return 'alma';
  if (name.includes('centos')) return 'centos';
  if (name.includes('red hat') || name.includes('rhel')) return 'rhel';
  if (name.includes('fedora')) return 'fedora';
  if (name.includes('alpine')) return 'alpine';
  if (name.includes('manjaro')) return 'manjaro';
  if (name.includes('arch')) return 'arch';
  if (name.includes('opensuse') || name.includes('suse')) return 'opensuse';
  if (name.includes('sles') || name.includes('suse linux enterprise')) return 'sles';
  if (name.includes('amazon') || name.includes('amzn')) return 'amazon';
  
  return 'generic';
}

// ═══════════════════════════════════════════════════════════════════════════
// 图标获取函数
// ═══════════════════════════════════════════════════════════════════════════

export interface OsIconInfo {
  icon: LucideIcon;
  color: string;
  bgColor: string;
  label: string;
  distro?: LinuxDistro;
}

/**
 * 获取 OS 图标信息
 * @param osType 操作系统类型
 * @param osName 操作系统名称（用于检测 Linux 发行版）
 * @returns 图标配置信息
 */
export function getOsIconInfo(osType?: string, osName?: string): OsIconInfo {
  const type = (osType || 'Unknown') as OsType;
  
  // Linux 特殊处理：检测发行版
  if (type === 'Linux' && osName) {
    const distro = detectLinuxDistro(osName);
    const distroColors = DISTRO_COLORS[distro];
    return {
      icon: Terminal,
      color: distroColors.color,
      bgColor: distroColors.bgColor,
      label: distroColors.label,
      distro,
    };
  }
  
  // 其他 OS 类型
  const config = OS_TYPE_ICONS[type] || OS_TYPE_ICONS.default;
  return {
    icon: config.icon,
    color: config.color,
    bgColor: config.bgColor,
    label: config.label,
  };
}

/**
 * 获取简化的 OS 类型标签
 * @param osType 操作系统类型
 * @param osName 操作系统名称
 * @returns 简短标签
 */
export function getOsLabel(osType?: string, osName?: string): string {
  if (!osType || osType === 'Unknown') return 'Unknown';
  
  if (osType === 'Linux' && osName) {
    const distro = detectLinuxDistro(osName);
    return DISTRO_COLORS[distro].label;
  }
  
  // Windows 变体简化
  if (osType.startsWith('Windows_')) {
    const variant = osType.replace('Windows_', '');
    return `Win (${variant})`;
  }
  
  return osType;
}

// ═══════════════════════════════════════════════════════════════════════════
// React 组件
// ═══════════════════════════════════════════════════════════════════════════

export type OsIconSize = 'sm' | 'md' | 'lg' | 'xl';

interface OsIconProps {
  osType?: string;
  osName?: string;
  size?: OsIconSize;
  className?: string;
  showLabel?: boolean;
  variant?: 'default' | 'filled' | 'outlined';
}

const SIZE_MAP: Record<OsIconSize, { icon: number; container: string }> = {
  sm: { icon: 14, container: 'w-5 h-5' },
  md: { icon: 18, container: 'w-7 h-7' },
  lg: { icon: 24, container: 'w-10 h-10' },
  xl: { icon: 32, container: 'w-12 h-12' },
};

/**
 * OS 图标组件
 * @example
 * // 仅图标
 * <OsIcon osType="Linux" osName="Ubuntu 22.04" />
 * 
 * // 带标签
 * <OsIcon osType="Linux" osName="CentOS 7" size="md" showLabel />
 * 
 * // 填充样式
 * <OsIcon osType="Windows" variant="filled" size="lg" />
 */
export function OsIcon({
  osType,
  osName,
  size = 'md',
  className,
  showLabel = false,
  variant = 'default',
}: OsIconProps) {
  const { icon: Icon, color, bgColor, label } = getOsIconInfo(osType, osName);
  const { icon: iconSize, container } = SIZE_MAP[size];
  
  const containerClasses = cn(
    'inline-flex items-center justify-center rounded-md',
    variant === 'filled' && bgColor,
    variant === 'outlined' && 'border border-theme-border',
    container,
    className
  );
  
  if (showLabel) {
    return (
      <div className="inline-flex items-center gap-2">
        <div className={containerClasses}>
          <Icon className={cn(color)} size={iconSize} />
        </div>
        <span className="text-sm text-theme-text">{label}</span>
      </div>
    );
  }
  
  return (
    <div className={containerClasses} title={label}>
      <Icon className={cn(color)} size={iconSize} />
    </div>
  );
}

interface OsTypeBadgeProps {
  osType?: string;
  osName?: string;
  size?: OsIconSize;
  className?: string;
  variant?: 'default' | 'subtle' | 'dot';
}

/**
 * OS 类型徽章组件（用于列表展示）
 * @example
 * <OsTypeBadge osType="Linux" osName="Ubuntu 22.04" size="sm" />
 */
export function OsTypeBadge({
  osType,
  osName,
  size = 'sm',
  className,
  variant = 'default',
}: OsTypeBadgeProps) {
  const { color, bgColor, label } = getOsIconInfo(osType, osName);
  
  if (variant === 'dot') {
    return (
      <span 
        className={cn(
          'inline-block w-2 h-2 rounded-full',
          color.replace('text-', 'bg-'),
          className
        )}
        title={label}
      />
    );
  }
  
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium',
        variant === 'default' && [bgColor, color],
        variant === 'subtle' && 'bg-theme-bg-panel text-theme-text-muted',
        className
      )}
      title={osName || label}
    >
      <OsIcon osType={osType} osName={osName} size="sm" className="!w-4 !h-4" />
      {label}
    </span>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// 便捷导出
// ═══════════════════════════════════════════════════════════════════════════

export { Terminal as LinuxIcon };
export { Monitor as WindowsIcon };
export { Laptop as MacOSIcon };
export { Server as FreeBSDIcon };
export { HardDrive as UnknownOSIcon };
export { Cpu as GenericServerIcon };
