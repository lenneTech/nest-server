/**
 * Constants of the download tickets (`downloadTickets` config). Import-free leaf.
 */

/** The framework model of the tickets */
export const DOWNLOAD_TICKET_MODEL = 'CoreDownloadTicket';

/** Its collection on MongoDB; a SQL source keeps it as the table `download_tickets` */
export const DOWNLOAD_TICKET_COLLECTION = 'downloadTickets';

/** DI token of the options `CoreDownloadTicketModule.forRoot()` received */
export const DOWNLOAD_TICKET_OPTIONS = 'DOWNLOAD_TICKET_OPTIONS';

/** Defaults of `downloadTickets` */
export const DOWNLOAD_TICKET_DEFAULTS = {
  /** The longest lifetime a caller may ask for, in minutes (one day) */
  maxTtlMinutes: 1440,
  /** Route prefix of the redeem route */
  path: 'downloads',
  /** Lifetime of a ticket, in minutes */
  ttlMinutes: 15,
};

/** Bytes of randomness in a ticket token (256 bits) */
export const DOWNLOAD_TICKET_TOKEN_BYTES = 32;

/** The shape of a token: 32 bytes as base64url, 43 characters. Anything else is answered without a database read */
export const DOWNLOAD_TICKET_TOKEN_PATTERN = /^[\w-]{43}$/;

/** The largest payload a ticket stores, as JSON, in bytes */
export const DOWNLOAD_TICKET_PAYLOAD_LIMIT = 64 * 1024;

/** The longest producer name */
export const DOWNLOAD_TICKET_PRODUCER_NAME_LENGTH = 100;
