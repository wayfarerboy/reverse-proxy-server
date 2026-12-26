const config = {
  domains: {
    'one.domain.com': 3000,
    'two.domain.com': 3001,
    'three.domain.com': 5002,
  },
  // Optional: per-host PWA manifest name/short_name overrides. An optional
  // `workspace` names a Pi Roam workspace whose branding logo becomes the
  // install icon.
  manifests: {
    'one.domain.com': {
      name: 'One',
      short_name: 'One',
      workspace: '00000000-0000-0000-0000-000000000000',
    },
  },
  etcPath: '/opt/homebrew/etc',
};

export default config;
