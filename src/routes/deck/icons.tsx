import type { FC } from 'hono/jsx';
import type { ArtifactKind } from '../../types';

interface IconProps {
  size?: number;
  class?: string;
}

const Svg: FC<IconProps & { children?: unknown }> = ({
  size = 15,
  class: cls,
  children,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    class={cls}
    aria-hidden="true"
  >
    {children}
  </svg>
);

export const IconRadar: FC<IconProps> = (p) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3v3" />
  </Svg>
);

export const IconList: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
  </Svg>
);

export const IconKanban: FC<IconProps> = (p) => (
  <Svg {...p}>
    <rect x="3" y="4" width="5" height="16" rx="1" />
    <rect x="10" y="4" width="5" height="10" rx="1" />
    <rect x="17" y="4" width="4" height="13" rx="1" />
  </Svg>
);

export const IconUserCircle: FC<IconProps> = (p) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="10" r="3" />
    <path d="M7 18.5a5 5 0 0 1 10 0" />
  </Svg>
);

export const IconUsers: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="3.5" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a3.5 3.5 0 0 1 0 6.75" />
  </Svg>
);

export const IconPaperclip: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </Svg>
);

export const IconArrowLeft: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="m12 19-7-7 7-7" />
    <path d="M19 12H5" />
  </Svg>
);

export const IconArrowUpRight: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M7 17 17 7" />
    <path d="M7 7h10v10" />
  </Svg>
);

export const IconChevronRight: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="m9 18 6-6-6-6" />
  </Svg>
);

export const IconClock: FC<IconProps> = (p) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Svg>
);

export const IconAlert: FC<IconProps> = (p) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v4" />
    <path d="M12 16h.01" />
  </Svg>
);

export const IconSwap: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="m17 2 4 4-4 4" />
    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
    <path d="m7 22-4-4 4-4" />
    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
  </Svg>
);

export const IconHand: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M18 11V6a2 2 0 0 0-4 0" />
    <path d="M14 10V4a2 2 0 0 0-4 0v6" />
    <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
    <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
  </Svg>
);

export const IconCheck: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M20 6 9 17l-5-5" />
  </Svg>
);

export const IconCornerUpLeft: FC<IconProps> = (p) => (
  <Svg {...p}>
    <polyline points="9 14 4 9 9 4" />
    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  </Svg>
);

export const IconTheme: FC<IconProps> = (p) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
  </Svg>
);

export const IconClose: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </Svg>
);

export const IconBench: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M4 11h16" />
    <path d="M5 7h14" />
    <path d="M3 15h18" />
    <path d="M6 15v5" />
    <path d="M18 15v5" />
  </Svg>
);

export const IconSprout: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M7 20h10" />
    <path d="M12 20v-8" />
    <path d="M12 12c0-4 3-7 7-7 0 4-3 7-7 7Z" />
    <path d="M12 14c0-3.5-2.5-6-6-6 0 3.5 2.5 6 6 6Z" />
  </Svg>
);

export const ArtifactKindIcon: FC<{ kind: ArtifactKind; size?: number }> = ({
  kind,
  size = 16,
}) => {
  switch (kind) {
    case 'image':
      return (
        <Svg size={size}>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </Svg>
      );
    case 'video':
      return (
        <Svg size={size}>
          <rect x="2" y="5" width="15" height="14" rx="2" />
          <path d="m17 10 5-3v10l-5-3Z" />
        </Svg>
      );
    case 'code':
      return (
        <Svg size={size}>
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </Svg>
      );
    case 'sheet':
      return (
        <Svg size={size}>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M3 9h18M3 15h18M9 3v18" />
        </Svg>
      );
    default:
      return (
        <Svg size={size}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
          <path d="M14 2v6h6" />
        </Svg>
      );
  }
};

const AVATAR_PALETTE = [
  { bg: '#e0e7ff', fg: '#3730a3' },
  { bg: '#d1fae5', fg: '#065f46' },
  { bg: '#fef3c7', fg: '#92400e' },
  { bg: '#fce7f3', fg: '#9d174d' },
  { bg: '#e0f2fe', fg: '#075985' },
  { bg: '#f3e8ff', fg: '#6b21a8' },
];

function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0;
  }
  return h;
}

export const AgentAvatar: FC<{
  name: string;
  avatarUrl?: string | null;
  large?: boolean;
  xl?: boolean;
}> = ({ name, avatarUrl, large = false, xl = false }) => {
  const sizeCls = xl ? ' xl' : large ? ' lg' : '';
  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={name}
        class={`avatar avatar-img${sizeCls}`}
        loading="lazy"
      />
    );
  }
  const palette = AVATAR_PALETTE[hashName(name) % AVATAR_PALETTE.length];
  const initial = Array.from(name.trim())[0] ?? '?';
  return (
    <span
      class={`avatar${sizeCls}`}
      style={`background:${palette.bg}; color:${palette.fg};`}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
};
