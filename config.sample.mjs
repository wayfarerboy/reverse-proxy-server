const config = {
  domains: {
    'one.domain.com': 3000,
    'two.domain.com': 3001,
    'three.domain.com': 5002,
  },
  // Optional: per-host PWA manifest name/short_name overrides.
  manifests: {
    'one.domain.com': { name: 'One', short_name: 'One' },
  },
  etcPath: '/opt/homebrew/etc',
};

export default config;
