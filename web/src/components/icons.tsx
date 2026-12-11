// Small inline icons; they take the current text colour.
type Props = { size?: number };
const svg = (size: number) => ({
  width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true,
});

export const Logo = ({ size = 22 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8" fill="var(--accent)" />
    <path d="M8 18v-4M12 22V10M16 25V7M20 21v-10M24 18v-4" stroke="white" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
);
export const PlayIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" /></svg>
);
export const PauseIcon = ({ size = 20 }: Props) => (
  <svg {...svg(size)} fill="currentColor" stroke="none"><rect x="5.5" y="4" width="4.5" height="16" rx="1.2" /><rect x="14" y="4" width="4.5" height="16" rx="1.2" /></svg>
);
export const UploadIcon = ({ size = 22 }: Props) => (
  <svg {...svg(size)}><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15" /></svg>
);
export const WaveIcon = ({ size = 18 }: Props) => (
  <svg {...svg(size)}><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" /></svg>
);
export const SparkleIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M12 3.5 13.8 9a1 1 0 0 0 .7.7L20 11.5l-5.5 1.8a1 1 0 0 0-.7.7L12 19.5 10.2 14a1 1 0 0 0-.7-.7L4 11.5l5.5-1.8a1 1 0 0 0 .7-.7Z" /></svg>
);
export const TextIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M4 6h16M4 11h16M4 16h10" /></svg>
);
export const CheckIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
);
export const AlertIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5M12 16.5v.01" /></svg>
);
export const BackIcon = ({ size = 16 }: Props) => (
  <svg {...svg(size)}><path d="M15 5l-7 7 7 7" /></svg>
);
export const Spinner = ({ size = 16 }: Props) => (
  <svg {...svg(size)} className="spinner"><path d="M12 3a9 9 0 1 0 9 9" /></svg>
);
