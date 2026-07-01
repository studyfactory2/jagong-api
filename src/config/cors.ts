const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

export function configuredCorsOrigins(): string[] {
  const raw = process.env.CORS_ORIGINS ?? process.env.FRONTEND_ORIGIN ?? '';
  const configured = raw.split(',').map(normalizeOrigin).filter(Boolean);

  if (configured.length > 0) return configured;
  if (process.env.NODE_ENV === 'production') return [];
  return DEV_ORIGINS;
}

export function corsOptions() {
  const allowedOrigins = configuredCorsOrigins();

  return {
    origin(
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) {
      if (!origin) {
        callback(null, true);
        return;
      }

      callback(null, allowedOrigins.includes(normalizeOrigin(origin)));
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Requested-With'],
    maxAge: 600,
  };
}

export function websocketCorsOptions() {
  return {
    origin: configuredCorsOrigins(),
  };
}
