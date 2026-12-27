'use strict';

// The staging launcher injects this transport. It has no network client.
function createSyntheticAhla() {
  const sessions = new WeakMap();
  return {
    async login({ phone, password }) {
      const match = /^stage-ahla-[a-f0-9]{16}:(\d{4})$/.exec(password);
      if (!match || !/^\+2135550000[0-9]{2}$/.test(phone)) throw new Error('Synthetic credentials required');
      const account = {};
      sessions.set(account,{ pin:match[1], label:phone.slice(-2), open:false });
      return account;
    },
    async dispatch(account, payload) {
      const session = sessions.get(account);
      if (!session) throw new Error('Unknown synthetic account');
      if (payload.service_code) {
        session.open = true;
        session.balance = payload.service_code === '*BalancePDV';
        return { code:0, data:{ nb_session_id:'1', session_continue:1, text:[['','Code PIN']] } };
      }
      if (!session.open || payload.session_id !== '1') return { code:1 };
      session.open = false;
      if (payload.msg !== session.pin) return { code:1 };
      if (session.balance) return { code:0,data:{ nb_session_id:'1',session_continue:0,text:[
        ['',`Compte Storm : ${1000+Number(session.label)}`],
        ['',`Fidélité : ${100+Number(session.label)}`],
        ['',`Bonus : ${10+Number(session.label)}`],
      ] } };
      return { code:0, data:{ nb_session_id:'1', session_continue:0, text:[['','Synthetic Ahla confirmed store fixture '+session.label]] } };
    },
  };
}

module.exports = { createSyntheticAhla };
