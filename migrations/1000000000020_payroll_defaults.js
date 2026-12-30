'use strict';
// Schema is owned by migrations 8 and 19. Preserve configured rates and history.
const defaults = {
  sim_commission:           50,
  app_install_commission:   25,
  new_client_commission:    25,
  daily_storm_threshold:    25000,
  daily_storm_bonus:        100,
  punctuality_daily_bonus:  35,
  punctuality_grace_minutes: 15,
  looks_bonus:              0,
  top_storm_bonus:          1000,
  absence_day_penalty:      0,
  insurance_amount:         0,
};
exports.up = async pgm => {
  for (const [key,value] of Object.entries(defaults)) {
    await pgm.db.query('INSERT INTO payroll_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING',[key,value]);
  }
  const {rows:[{count}]} = await pgm.db.query('SELECT count(*)::int AS count FROM payroll_settings_history');
  if (!count) await pgm.db.query(`        INSERT INTO payroll_settings_history (
          effective_from,
          sim_commission, app_install_commission, new_client_commission,
          daily_storm_threshold, daily_storm_bonus,
          punctuality_daily_bonus, punctuality_grace_minutes,
          looks_bonus, top_storm_bonus, absence_day_penalty, insurance_amount
        ) VALUES (
          '2000-01-01'::date,
          0, 0, 0,
          25000, 0,
          0, 15,
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'looks_bonus'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'top_storm_bonus'), 1000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'absence_day_penalty'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'insurance_amount'), 0)
        ), (
          date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date,
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'sim_commission'), 50),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'app_install_commission'), 25),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'daily_storm_threshold'), 25000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'daily_storm_bonus'), 100),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'punctuality_daily_bonus'), 35),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'punctuality_grace_minutes'), 15),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'looks_bonus'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'top_storm_bonus'), 1000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'absence_day_penalty'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'insurance_amount'), 0)
        )
`);
};
exports.down = () => {}; // Never delete configured or historical payroll values.
