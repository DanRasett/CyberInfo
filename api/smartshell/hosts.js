const { getToken, graphql, handleError, sendJson } = require('../_smartshell');

const BOOKING_STATUSES = new Set(['ACTIVE', 'REDEEMED']);

const getBookingIds = async (hostIds, token) => {
  const data = await graphql(
    `
      query HostBookings {
        getBookings(hostIds:[${hostIds.join(',')}], first:100) {
          data { id }
        }
      }
    `,
    token,
  );

  return Array.isArray(data.getBookings?.data)
    ? data.getBookings.data.map((booking) => Number(booking.id)).filter(Number.isInteger)
    : [];
};

const getBooking = async (id, token) => {
  const data = await graphql(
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

  return data.getBooking;
};

const addBookingsToHosts = async (hosts, token) => {
  const hostIds = hosts.map((host) => Number(host.id)).filter(Number.isInteger);
  if (hostIds.length === 0) return hosts;

  try {
    const bookingIds = [...new Set(await getBookingIds(hostIds, token))];
    const bookings = (await Promise.all(bookingIds.map((id) => getBooking(id, token))))
      .filter((booking) => booking && BOOKING_STATUSES.has(String(booking.status ?? '').toUpperCase()));
    const bookingsByHost = new Map();

    for (const booking of bookings) {
      for (const host of Array.isArray(booking.hosts) ? booking.hosts : []) {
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

    return hosts.map((host) => {
      const directBookings = Array.isArray(host.bookings) ? host.bookings : [];
      const fetchedBookings = bookingsByHost.get(Number(host.id)) ?? [];
      const bookingsById = new Map(
        [...directBookings, ...fetchedBookings].map((booking) => [String(booking.id ?? `${booking.status}:${booking.from}:${booking.to}`), booking]),
      );
      return {
        ...host,
        bookings: [...bookingsById.values()],
      };
    });
  } catch {
    return hosts;
  }
};

module.exports = async function handler(_req, res) {
  try {
    const token = await getToken();
    const data = await graphql(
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
      token,
    );

    sendJson(res, 200, await addBookingsToHosts(data.hostsOverview ?? [], token));
  } catch (error) {
    handleError(res, error);
  }
};
