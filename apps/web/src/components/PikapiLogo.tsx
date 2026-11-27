import type { ImgHTMLAttributes } from 'react';

interface PikapiLogoProps {
  /** Pixel size of the square logo mark */
  size?: number;
  /** Render the "Pikapi" wordmark alongside the logo mark */
  showWordmark?: boolean;
  /** Optional custom class for the wrapper */
  className?: string;
  /** Optional custom class for the wordmark text */
  wordmarkClassName?: string;
}

export function PikapiMark({
  size = 28,
  alt = '',
  className = '',
  ...props
}: { size?: number } & Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'width' | 'height'>) {
  return (
    <img
      src="/logo.png"
      alt={alt}
      width={size}
      height={size}
      decoding="async"
      className={`block shrink-0 rounded-[2px] border border-[#222222] bg-[#0f0f0f] object-cover ${className}`.trim()}
      style={{ width: size, height: size }}
      {...props}
    />
  );
}

export function PikapiLogo({
  size = 28,
  showWordmark = true,
  className = '',
  wordmarkClassName = 'text-[15px] font-medium tracking-[-0.02em] text-white',
}: PikapiLogoProps) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-2.5 ${className}`.trim()}>
      <PikapiMark size={size} alt={showWordmark ? '' : 'Pikapi'} aria-hidden={showWordmark || undefined} />
      {showWordmark ? <span className={wordmarkClassName}>Pikapi</span> : null}
    </span>
  );
}
