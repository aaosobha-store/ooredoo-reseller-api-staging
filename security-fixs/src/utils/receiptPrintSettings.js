'use strict';

const DEFAULTS = {
  paper_width_mm: 57,
  printable_width_mm: 48,
  font_size_px: 10.5,
  bottom_feed_mm: 6,

  show_store_name: true,
  store_name: 'Ooredoo Store',
  show_branch_name: true,
  branch_name: 'AAO Sobha & Ain Meraine',
  show_store_subtitle: true,
  store_subtitle: 'Official Retail Partner',
  show_store_phone: false,
  store_phone: '',
  show_store_address: false,
  store_address: '',

  show_date: true,
  show_ticket_id: true,
  show_type: true,
  show_customer_name: true,
  show_customer_phone: true,

  show_item_type_badge: true,
  show_item_discounts: true,
  show_subtotal_breakdown: true,

  show_loyalty_section: true,
  show_points_earned: true,
  show_points_used: true,
  show_new_balance: true,

  show_social_qr: false,
  qr_heading: 'Follow us on social media',
  qr_size_mm: 22,
  qr_1_label: 'Instagram',
  qr_1_url: '',
  qr_2_label: 'Facebook',
  qr_2_url: '',
  qr_3_label: 'TikTok',
  qr_3_url: '',

  show_footer: true,
  footer_line_1: 'THANK YOU FOR YOUR VISIT!',
  footer_line_2: 'Thank you for your loyalty.',
};

const KNOWN_KEYS = Object.keys(DEFAULTS);

const NUM_RULES = {
  paper_width_mm:     { min: 44, max: 100, label: 'Paper width (mm)' },
  printable_width_mm: { min: 36, max: 96,  label: 'Printable width (mm)' },
  font_size_px:       { min: 8,  max: 16,  label: 'Font size (px)' },
  bottom_feed_mm:     { min: 0,  max: 30,  label: 'Bottom feed (mm)' },
  qr_size_mm:         { min: 14, max: 42,  label: 'QR size (mm)' },
};

const BOOL_KEYS = [
  'show_store_name',
  'show_branch_name',
  'show_store_subtitle',
  'show_store_phone',
  'show_store_address',
  'show_date',
  'show_ticket_id',
  'show_type',
  'show_customer_name',
  'show_customer_phone',
  'show_item_type_badge',
  'show_item_discounts',
  'show_subtotal_breakdown',
  'show_loyalty_section',
  'show_points_earned',
  'show_points_used',
  'show_new_balance',
  'show_social_qr',
  'show_footer',
];

const STR_RULES = {
  store_name:     { max: 80,  label: 'Store name' },
  branch_name:    { max: 100, label: 'Branch name' },
  store_subtitle: { max: 100, label: 'Store subtitle' },
  store_phone:    { max: 40,  label: 'Store phone' },
  store_address:  { max: 140, label: 'Store address' },
  footer_line_1:  { max: 100, label: 'Footer line 1' },
  qr_heading:     { max: 80,  label: 'QR heading' },
  qr_1_label:     { max: 30,  label: 'QR 1 label' },
  qr_1_url:       { max: 300, label: 'QR 1 URL', isUrl: true },
  qr_2_label:     { max: 30,  label: 'QR 2 label' },
  qr_2_url:       { max: 300, label: 'QR 2 URL', isUrl: true },
  qr_3_label:     { max: 30,  label: 'QR 3 label' },
  qr_3_url:       { max: 300, label: 'QR 3 URL', isUrl: true },
  footer_line_2:  { max: 100, label: 'Footer line 2' },
};

// Strip angle brackets from print text to block Stored XSS in popup print windows (MD-03)
const stripHtmlChars = (str) => str.replace(/[<>]/g, '');

const isValidHttpUrl = (str) => {
  try {
    const parsed = new URL(str);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
};

const pickKnown = (raw) => {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const k of KNOWN_KEYS) {
    if (Object.hasOwn(raw, k) && raw[k] !== undefined) out[k] = raw[k];
  }
  return out;
};

const validateSettings = (input, base = DEFAULTS) => {
  const merged = { ...DEFAULTS, ...pickKnown(base), ...pickKnown(input) };
  const settings = {};
  const errors = [];

  for (const [k, rule] of Object.entries(NUM_RULES)) {
    const n = Number(merged[k]);
    if (!Number.isFinite(n) || n < rule.min || n > rule.max) {
      errors.push(`${rule.label} must be between ${rule.min} and ${rule.max}.`);
    } else {
      settings[k] = Math.round(n * 100) / 100;
    }
  }

  if (
    Number.isFinite(settings.paper_width_mm) &&
    Number.isFinite(settings.printable_width_mm) &&
    settings.printable_width_mm > settings.paper_width_mm
  ) {
    errors.push('Printable width cannot be larger than paper width.');
  }

  for (const k of BOOL_KEYS) {
    settings[k] = Boolean(merged[k]);
  }

  for (const [k, rule] of Object.entries(STR_RULES)) {
    const rawStr = merged[k] === null || merged[k] === undefined ? '' : String(merged[k]).trim();
    const s = rule.isUrl ? rawStr : stripHtmlChars(rawStr);
    if (s.length > rule.max) {
      errors.push(`${rule.label} cannot exceed ${rule.max} characters.`);
    } else if (rule.isUrl && s !== '' && !isValidHttpUrl(s)) {
      errors.push(`${rule.label} must be a valid http:// or https:// URL.`);
    } else {
      settings[k] = s;
    }
  }

  return { settings, errors };
};

module.exports = { DEFAULTS, pickKnown, validateSettings };
