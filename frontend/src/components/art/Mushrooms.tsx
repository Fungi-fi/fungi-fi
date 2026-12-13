/** Silhouetted mushroom cluster for the forest floor along the bottom of the page. */
export function ForestFloor({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 1440 220"
      preserveAspectRatio="xMidYMax slice"
      className={className}
      aria-hidden
    >
      <defs>
        <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1d1530" />
          <stop offset="1" stopColor="#0d0a17" />
        </linearGradient>
      </defs>
      <g fill="#0c4356" opacity=".55">
        <path d="M0 170c120-30 260-40 380-20s260 30 400 0 300-40 420-10 180 20 240 10v70H0Z" />
      </g>
      <g fill="url(#floor)">
        {/* Back row */}
        <path d="M150 170v-40c0-6-4-10-10-12-16-6-26-16-24-26 2-12 22-20 44-20s42 8 44 20c2 10-8 20-24 26-6 2-10 6-10 12v40Z" opacity=".7" />
        <path d="M1190 175v-55c0-8-5-12-12-15-20-8-34-20-31-34 3-15 28-26 56-26s53 11 56 26c3 14-11 26-31 34-7 3-12 7-12 15v55Z" opacity=".7" />
        <path d="M640 175v-30c0-5-3-8-8-9-12-4-19-11-18-19 2-9 16-15 33-15s31 6 33 15c1 8-6 15-18 19-5 1-8 4-8 9v30Z" opacity=".6" />
        {/* Front row */}
        <path d="M300 200v-60c0-10-6-16-15-20-30-12-50-30-46-50 4-22 40-38 82-38s78 16 82 38c4 20-16 38-46 50-9 4-15 10-15 20v60Z" />
        <path d="M980 205v-45c0-7-4-12-11-15-22-9-37-22-34-37 3-16 29-28 60-28s57 12 60 28c3 15-12 28-34 37-7 3-11 8-11 15v45Z" />
        <path d="M60 210v-35c0-6-3-9-8-11-14-5-22-13-20-22 2-10 18-17 37-17s35 7 37 17c2 9-6 17-20 22-5 2-8 5-8 11v35Z" />
        <path d="M1360 210v-40c0-6-3-10-9-12-17-6-27-15-25-26 2-12 22-20 45-20s43 8 45 20c2 11-8 20-25 26-6 2-9 6-9 12v40Z" />
        <path d="M0 220v-28c140-12 300-10 460 4s320 14 480 2 340-12 500 6v16Z" />
      </g>
    </svg>
  );
}
