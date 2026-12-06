import React from 'react';
import { BookOpen, GraduationCap, User as UserIcon } from 'lucide-react';
import { MembershipCategory } from '../types';

interface MembershipBadgeIconProps {
  category?: MembershipCategory | string;
  showLabel?: boolean;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}

export const MembershipBadgeIcon: React.FC<MembershipBadgeIconProps> = ({
  category,
  showLabel = false,
  size = 'sm',
  className = '',
}) => {
  if (!category) return null;
  const iconSizeClass = size === 'md' ? 'w-3.5 h-3.5' : 'w-3 h-3';
  const textSizeClass = size === 'md' ? 'text-[11px] px-2 py-0.5' : 'text-[10px] px-1.5 py-0.5';

  if (category === 'High School Student') {
    return (
      <span
        className={`inline-flex items-center gap-1 ${textSizeClass} font-medium text-[#5c463b] bg-[#fbf7ed] rounded-md border border-[#eadfce]/80 ${className}`}
        title="High School Student"
      >
        <BookOpen className={`${iconSizeClass} text-[#8b6508]`} aria-hidden="true" />
        {showLabel && <span>High School Student</span>}
      </span>
    );
  }

  if (category === 'College Student') {
    return (
      <span
        className={`inline-flex items-center gap-1 ${textSizeClass} font-medium text-[#365646] bg-[#dce8d8]/60 rounded-md border border-[#c4d9bf]/80 ${className}`}
        title="College Student"
      >
        <GraduationCap className={`${iconSizeClass} text-[#46705b]`} aria-hidden="true" />
        {showLabel && <span>College Student</span>}
      </span>
    );
  }

  if (category === 'Community Individual') {
    return (
      <span
        className={`inline-flex items-center gap-1 ${textSizeClass} font-medium text-[#5c463b] bg-[#f4df9e]/40 rounded-md border border-[#e8ce82]/80 ${className}`}
        title="Community Individual"
      >
        <UserIcon className={`${iconSizeClass} text-[#694c03]`} aria-hidden="true" />
        {showLabel && <span>Community Individual</span>}
      </span>
    );
  }

  return null;
};
