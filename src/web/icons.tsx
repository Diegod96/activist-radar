const paths = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  campaign: 'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
  cluster: 'M8 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM1 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M16 4a4 4 0 0 1 0 8m2 2a5 5 0 0 1 4 5v2',
  overlap: 'M15 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm8 0a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 5.5 5 5',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  check: 'm5 12 4 4L19 6',
  pause: 'M9 6v12m6-12v12',
  tour: 'M8 5v14l11-7z',
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}

export function RadarMark() {
  return (
    <svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M29 13a13.5 13.5 0 1 1-10-10M24 15a8 8 0 1 1-7-7M16 16 28 4" strokeLinecap="round" />
      <circle cx="16" cy="16" r="2" fill="currentColor" />
      <circle cx="8.5" cy="22" r="2.8" fill="currentColor" stroke="none" />
    </svg>
  );
}
