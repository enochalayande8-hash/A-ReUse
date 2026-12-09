import React, { useEffect, useState } from 'react';

interface UserAvatarProps {
  src?: string | null;
  alt?: string;
  fallbackText?: string | null;
  defaultInitial?: string;
  imgClassName: string;
  fallbackClassName: string;
}

export const UserAvatar: React.FC<UserAvatarProps> = ({
  src,
  alt = 'User',
  fallbackText,
  defaultInitial = 'M',
  imgClassName,
  fallbackClassName,
}) => {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  const cleanSrc = typeof src === 'string' ? src.trim() : '';
  const initialSource = (fallbackText || alt || defaultInitial).trim();
  const initial = initialSource ? initialSource.charAt(0).toUpperCase() : defaultInitial;

  if (cleanSrc && !hasError) {
    return (
      <img
        src={cleanSrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setHasError(true)}
        className={imgClassName}
      />
    );
  }

  return <div className={fallbackClassName}>{initial}</div>;
};
