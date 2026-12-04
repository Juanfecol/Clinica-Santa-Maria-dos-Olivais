const GAS_URL =
  process.env.SMO_GAS_URL ||
  'https://script.google.com/macros/s/AKfycby9d6TpWDA07kU4aSGrKpwQbGdAw_XuE3S2uQog59u335r5EcKZVcrj-VrFLdadCoBNpA/exec';

function cleanVal(v) {
  if (v === undefined || v === null) return '';
  const s = String(Array.isArray(v) ? v[0] : v).trim();
  if (!s || /^\{\{.*\}\}$/.test(s) || s === 'undefined' || s === 'null') return '';
  return s;
}

function mergeParams(req) {
  const merged = {};
  const q = req.query || {};
  for (const [k, v] of Object.entries(q)) {
    const cv = cleanVal(v);
    if (cv) merged[k] = cv;
  }
  let body = req.body;
  if (typeof body === 'string' && body.trim()) {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  if (body && typeof body === 'object') {
    const unwrap = [body, body.args, body.arguments, body.parameters, body.customData, body.payload];
    for (const src of unwrap) {
      if (!src || typeof src !== 'object') continue;
      for (const [k, v] of Object.entries(src)) {
        if (typeof v === 'object' && v !== null) continue;
        const cv = cleanVal(v);
        if (cv) merged[k] = cv;
      }
    }
  }
  // Normalize single-word & camelCase aliases (GHL CAP camelCases snake_case keys!)
  const aliasMap = [
    ['especialidade_ou_medico', ['especialidade', 'especialidadeOuMedico', 'tratamento', 'medico']],
    ['nome_paciente', ['nome', 'nomePaciente', 'name']],
    ['telefone', ['phone', 'telefono', 'telemovel']],
    ['nova_data', ['data', 'novaData', 'dataIso', 'data_iso']],
    ['nova_hora', ['hora', 'novaHora']],
    ['modo_operacao', ['modo', 'modoOperacao']],
  ];
  for (const [target, sources] of aliasMap) {
    if (!merged[target]) {
      for (const s of sources) {
        if (merged[s]) {
          merged[target] = merged[s];
          break;
        }
      }
    }
  }
  // Restore '+' stripped when GET query params decode '+41...' / '+351...' as space
  for (const pk of ['telefone', 'telefono', 'phone']) {
    if (merged[pk]) {
      const raw = String(merged[pk]).trim();
      const digits = raw.replace(/\D/g, '');
      if (!raw.startsWith('+') && digits.length >= 10 && digits.length <= 15) {
        merged[pk] = digits.startsWith('00') ? `+${digits.slice(2)}` : `+${digits}`;
      } else if (!raw.startsWith('+') && digits.length === 9 && /^[239]/.test(digits)) {
        merged[pk] = `+351${digits}`;
      }
    }
  }
  if (merged.telefone && !merged.telefono) merged.telefono = merged.telefone;
  if (!merged.action) merged.action = 'consultar_horarios';
  if (!merged.canal) merged.canal = 'chat';
  return merged;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const params = mergeParams(req);
    const canal = String(params.canal || 'chat').toLowerCase();
    const origAction = String(params.action || 'consultar_horarios').toLowerCase();
    const isVerificarConsulta =
      origAction === 'verificar_consulta' || origAction === 'verificar_consulta_paciente';
    const gasParams = { ...params };
    if (isVerificarConsulta) {
      gasParams.action = 'consultar_horarios';
    }
    if (origAction === 'agendar_consulta' && !gasParams.modo_operacao) {
      gasParams.modo_operacao = 'agendar_nova';
    }

    const upstream = await fetch(GAS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gasParams),
      redirect: 'follow',
    });

    const rawText = await upstream.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      return res.status(200).json({
        ok: false,
        error: 'upstream_non_json',
        http_status: upstream.status,
        resumo_voz:
          canal === 'voz'
            ? 'Neste momento não consegui aceder à agenda. Pergunte se prefere que transfira para a receção.'
            : undefined,
      });
    }

    if (isVerificarConsulta) {
      const c = data.consulta_atual_encontrada || null;
      if (c) {
        return res.status(200).json({
          ok: true,
          tem_consulta: true,
          data_iso: c.data_iso || '',
          data_pt: c.data_pt || '',
          hora: c.hora || '',
          medico: c.medico || '',
          resumo_consulta: `Consulta encontrada: ${c.data_pt || c.data_iso} às ${c.hora} com ${c.medico}.`,
        });
      }
      return res.status(200).json({
        ok: true,
        tem_consulta: false,
        data_iso: '',
        data_pt: '',
        hora: '',
        medico: '',
        resumo_consulta: 'Não encontrámos nenhuma consulta futura marcada com este número de telemóvel.',
      });
    }

    if (origAction === 'consultar_horarios') {
      const vagas = Array.isArray(data.vagas_disponiveis) ? [...data.vagas_disponiveis] : [];
      const outro = Array.isArray(data.vagas_mais_proximas_outro_periodo)
        ? [...data.vagas_mais_proximas_outro_periodo]
        : [];

      if (canal === 'voz') {
        const allRaw = [];
        const seenVoz = new Set();
        for (const v of [...outro, ...vagas]) {
          if (!v || !v.data_iso || !v.hora) continue;
          const key = `${v.data_iso}|${v.hora}|${v.medico || ''}`;
          if (!seenVoz.has(key)) {
            seenVoz.add(key);
            allRaw.push(v);
          }
        }
        allRaw.sort((a, b) =>
          `${a.data_iso} ${a.hora}`.localeCompare(`${b.data_iso} ${b.hora}`)
        );

        // Group chronologically by day and pick up to 2 well-spaced slots per day
        const byDay = [];
        const dayMap = new Map();
        for (const v of allRaw) {
          if (!dayMap.has(v.data_iso)) {
            const arr = [];
            dayMap.set(v.data_iso, arr);
            byDay.push({ data_iso: v.data_iso, slots: arr });
          }
          dayMap.get(v.data_iso).push(v);
        }

        const pickUpToTwo = (slots) => {
          if (slots.length <= 2) return slots;
          const first = slots[0];
          const toMin = (h) => {
            const [hh, mm] = String(h || '0:0').split(':').map(Number);
            return (hh || 0) * 60 + (mm || 0);
          };
          const m0 = toMin(first.hora);
          const spaced = slots.find((s, i) => i > 0 && toMin(s.hora) - m0 >= 60);
          return [first, spaced || slots[1]];
        };

        const topDays = byDay.slice(0, 2).map((d) => ({
          data_iso: d.data_iso,
          slots: pickUpToTwo(d.slots),
        }));

        const lista = [];
        for (const d of topDays) {
          for (const s of d.slots) lista.push(s);
        }

        const fmt = (v) =>
          v ? `${v.data_hora_pt} com ${v.medico} (data_iso=${v.data_iso}, hora=${v.hora})` : '';

        let resumo;
        if (topDays.length > 0) {
          const dayParts = topDays.map((d, idx) => {
            const s1 = d.slots[0];
            const diaPt = String(s1.data_hora_pt || d.data_iso).split(' às ')[0];
            if (d.slots.length >= 2) {
              const s2 = d.slots[1];
              const h1 = String(s1.hora).replace(':', 'h');
              const h2 = String(s2.hora).replace(':', 'h');
              const medPart =
                s1.medico === s2.medico
                  ? `com ${s1.medico}`
                  : `(${h1} com ${s1.medico}; ${h2} com ${s2.medico})`;
              return `Dia ${idx + 1}: ${diaPt} às ${h1} [data_iso=${s1.data_iso}, hora=${s1.hora}] ou às ${h2} [data_iso=${s2.data_iso}, hora=${s2.hora}] ${medPart}`;
            }
            return `Dia ${idx + 1}: ${fmt(s1)}`;
          });
          resumo = `VAGAS REAIS LIVRES VERIFICADAS (ATÉ 2 OPÇÕES POR DIA): ${dayParts.join(
            '; '
          )}. Quando um dia tiver 2 horários disponíveis, proponha logo as 2 opções desse dia (e se o primeiro dia só tiver 1 horário, proponha também o Dia 2) e pergunte qual prefere ou se prefere outra data.`;
        } else {
          resumo =
            'SEM_VAGAS_NESSE_FILTRO: Não há vaga livre nessa preferência exata. Pergunte que outra data ou período prefere.';
        }

        return res.status(200).json({
          ok: Boolean(data.ok),
          total_vagas: lista.length,
          slot_1: fmt(lista[0]),
          slot_2: fmt(lista[1]),
          slot_3: fmt(lista[2]),
          resumo_voz: resumo,
        });
      }

      const combined = [];
      const seen = new Set();
      for (const v of outro) {
        const k = `${v.data_iso}|${v.hora}|${v.medico}`;
        if (!seen.has(k)) {
          seen.add(k);
          combined.push({ ...v, nota: 'Vaga mais próxima disponível esta semana (outro período do dia)' });
        }
      }
      for (const v of vagas) {
        const k = `${v.data_iso}|${v.hora}|${v.medico}`;
        if (!seen.has(k)) {
          seen.add(k);
          combined.push(v);
        }
      }

      return res.status(200).json({
        ok: Boolean(data.ok),
        consulta_atual_encontrada: data.consulta_atual_encontrada || null,
        total_vagas_encontradas: combined.length,
        vagas_disponiveis: combined.slice(0, 6),
        instrucao_ia:
          outro.length > 0
            ? `ATENÇÃO: Há vaga MUITO mais próxima (${outro[0].data_hora_pt} com ${outro[0].medico}) noutro período! Propõe primeiro esta vaga próxima ao paciente e menciona a vaga do período pedido apenas como segunda opção, sempre em estilo curto de chat.`
            : data.instrucao_ia ||
              'Apresenta apenas as 2 melhores opções de vagas_disponiveis de forma curta e simpática por mensagem.',
      });
    }

    if (canal === 'voz') {
      return res.status(200).json({
        ok: Boolean(data.ok),
        status: data.status || (data.ok ? 'confirmado' : 'erro'),
        mensagem:
          data.mensagem ||
          data.message ||
          (data.ok
            ? `Operação concluída com sucesso para ${data.nova_data_pt || data.data_iso || ''} às ${data.nova_hora_pt || data.nova_hora || data.hora || ''} com ${data.medico || ''}.`
            : `Não foi possível concluir: ${data.error || 'horário indisponível'}`),
        medico: data.medico || '',
        data_iso: data.nova_data || data.data_iso || '',
        hora: data.nova_hora_pt || data.nova_hora || data.hora || '',
      });
    }

    if (data && typeof data === 'object' && 'resumo_voz' in data) {
      delete data.resumo_voz;
    }
    return res.status(200).json(data);
  } catch (err) {
    return res.status(200).json({
      ok: false,
      error: String(err && err.message ? err.message : err),
      resumo_voz: 'Não consegui consultar a agenda neste instante. Pergunte outra data ou passe à receção.',
    });
  }
}
