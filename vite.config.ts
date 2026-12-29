import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

type GraphqlResponse<T> = {
  data?: T;
  errors?: Array<{ message: string }>;
};

type SmartShellEnv = Record<string, string>;
type SmartShellBooking = {
  id?: number | string | null;
  hosts?: Array<number | { id?: number | string | null }> | null;
  status?: string | null;
  from?: string | null;
  to?: string | null;
};
type SmartShellHost = {
  id?: number | string | null;
  bookings?: SmartShellBooking[] | null;
  [key: string]: unknown;
};

const DEFAULT_GRAPHQL_URLS = [
  'https://billing.smartshell.gg/api/graphql',
  'https://owner.smartshell.gg/api/graphql',
  'https://mobile-auth.smartshell.gg/api/graphql',
  'https://host.smartshell.gg/api/graphql',
];

const writeJson = (res: import('node:http').ServerResponse, status: number, payload: unknown) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
};

const smartshellApi = (env: SmartShellEnv): Plugin => {
  const endpoints = [env.SMARTSHELL_GRAPHQL_URL, env.VITE_SMARTSHELL_GRAPHQL_URL, ...DEFAULT_GRAPHQL_URLS].filter(
    (url, index, list): url is string => typeof url === 'string' && url.length > 0 && list.indexOf(url) === index,
  );
  const companyId = env.SMARTSHELL_COMPANY_ID || env.VITE_SMARTSHELL_COMPANY_ID;
  let cachedToken: { value: string; expiresAt: number } | null = null;
  let workingEndpoint: string | null = null;

  const graphqlAt = async <T>(endpoint: string, query: string, token?: string): Promise<T> => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ query }),
    });

    if (!response.ok) {
      throw new Error(`SmartShell HTTP ${response.status}`);
    }

    const payload = (await response.json()) as GraphqlResponse<T>;

    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message).join('; '));
    }

    if (!payload.data) {
      throw new Error('SmartShell returned empty data');
    }

    return payload.data;
  };

  const graphql = async <T>(query: string, token?: string): Promise<T> => {
    const urls = workingEndpoint ? [workingEndpoint, ...endpoints.filter((url) => url !== workingEndpoint)] : endpoints;
    const errors: string[] = [];

    for (const endpoint of urls) {
      try {
        const data = await graphqlAt<T>(endpoint, query, token);
        workingEndpoint = endpoint;
        return data;
      } catch (error) {
        errors.push(`${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(errors.join('; '));
  };

  const getBookingIds = async (hostIds: number[], token: string) => {
    const data = await graphql<{ getBookings?: { data?: Array<{ id?: number | string | null }> } }>(
      `
        query HostBookings {
          getBookings(hostIds:[${hostIds.join(',')}], first:100) {
            data { id }
          }
        }
      `,
      token,
    );

    return (data.getBookings?.data ?? [])
      .map((booking) => Number(booking.id))
      .filter(Number.isInteger);
  };

  const getBooking = async (id: number, token: string) => {
    const data = await graphql<{ getBooking?: SmartShellBooking }>(
      `
        query Booking {
          getBooking(id:${id}) {
            id
            hosts
            from
            to
            status
          }
        }
      `,
      token,
    );

    return data.getBooking ?? null;
  };

  const addBookingsToHosts = async (hosts: SmartShellHost[], token: string) => {
    const hostIds = hosts.map((host) => Number(host.id)).filter(Number.isInteger);
    if (hostIds.length === 0) return hosts;

    try {
      const bookingIds = [...new Set(await getBookingIds(hostIds, token))];
      const bookings = (await Promise.all(bookingIds.map((id) => getBooking(id, token))))
        .filter((booking): booking is SmartShellBooking =>
          Boolean(booking && ['ACTIVE', 'REDEEMED'].includes(String(booking.status ?? '').toUpperCase())),
        );
      const bookingsByHost = new Map<number, SmartShellBooking[]>();

      for (const booking of bookings) {
        for (const host of booking.hosts ?? []) {
          const hostId = Number(typeof host === 'object' ? host.id : host);
          if (!Number.isInteger(hostId)) continue;
          const current = bookingsByHost.get(hostId) ?? [];
          current.push({
            id: booking.id,
            status: booking.status,
            from: booking.from,
            to: booking.to,
          });
          bookingsByHost.set(hostId, current);
        }
      }

      return hosts.map((host) => ({
        ...host,
        bookings: (() => {
          const directBookings = Array.isArray(host.bookings) ? host.bookings : [];
          const fetchedBookings = bookingsByHost.get(Number(host.id)) ?? [];
          const bookingsById = new Map(
            [...directBookings, ...fetchedBookings].map((booking) => [
              String(booking.id ?? `${booking.status}:${booking.from}:${booking.to}`),
              booking,
            ]),
          );
          return [...bookingsById.values()];
        })(),
      }));
    } catch {
      return hosts;
    }
  };

  const getToken = async () => {
    if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;

    if (!env.SMARTSHELL_LOGIN || !env.SMARTSHELL_PASSWORD || !companyId) {
      throw new Error('Set SMARTSHELL_LOGIN, SMARTSHELL_PASSWORD and SMARTSHELL_COMPANY_ID in .env');
    }

    const login = JSON.stringify(env.SMARTSHELL_LOGIN);
    const password = JSON.stringify(env.SMARTSHELL_PASSWORD);
    const data = await graphql<{ login: { access_token: string; expires_in: number } }>(`
      mutation Login {
        login(input: { login:${login}, password:${password}, company_id:${Number(companyId)} }) {
          access_token
          expires_in
        }
      }
    `);

    cachedToken = {
      value: data.login.access_token,
      expiresAt: Date.now() + Math.max(60, data.login.expires_in - 3600) * 1000,
    };

    return cachedToken.value;
  };

  return {
    name: 'cyberstreet-smartshell-api',
    configureServer(server) {
      server.middlewares.use('/api/smartshell/hosts', async (_req, res) => {
        try {
          const accessToken = await getToken();
          const data = await graphql<{ hostsOverview: SmartShellHost[] }>(
            `
              query Hosts {
                hostsOverview {
                  id
                  group_id
                  type_id
                  alias
                  position
                  in_service
                  online
                  locked
                  shell_mode
                  comment
                  bookings { id status from to }
                  client_sessions {
                    id
                    duration
                    elapsed
                    time_left
                    started_at
                    finished_at
                  }
                }
              }
            `,
            accessToken,
          );

          writeJson(res, 200, await addBookingsToHosts(data.hostsOverview ?? [], accessToken));
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });

      server.middlewares.use('/api/smartshell/tariffs', async (_req, res) => {
        try {
          const accessToken = await getToken();
          const data = await graphql<{ tariffs: { data: unknown[] } }>(
            `
              query Tariffs {
                tariffs(page:1) {
                  data {
                    id
                    title
                    duration
                    description
                    is_active
                    show_in_shell
                    show_in_billing
                    online_booking_enabled
                    price_list {
                      cost_map {
                        title
                        value
                      }
                    }
                  }
                }
              }
            `,
            accessToken,
          );

          writeJson(res, 200, data.tariffs.data);
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });

      server.middlewares.use('/api/smartshell/shift', async (_req, res) => {
        try {
          const accessToken = await getToken();
          const data = await graphql<{
            activeWorkShift: {
              worker?: {
                id?: number | string | null;
                first_name?: string | null;
                last_name?: string | null;
                middle_name?: string | null;
                nickname?: string | null;
                phone?: string | null;
              } | null;
            } | null;
          }>(
            `
              query ActiveShift {
                activeWorkShift {
                  worker {
                    id
                    first_name
                    last_name
                    middle_name
                    nickname
                    phone
                  }
                }
              }
            `,
            accessToken,
          );

          writeJson(res, 200, data.activeWorkShift ?? null);
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
    },
  };
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  return {
    plugins: [react(), smartshellApi(env)],
    resolve: {
      alias: {
        'react-native': 'react-native-web',
      },
    },
  };
});
