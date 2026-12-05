const keys = [
  'Actual model',
  'Actual response',
  'Routing variant',
  'Same-family routing variant (often rollout or tiering)',
  'Cross-family model',
  'Matched',
  'Switched in session',
  'Switched in turn',
  'Synced with account switch',
  'Switched within same account',
  'Routing variant/diff',
  'Service tier',
  'Full model'
];

const translations = {
  fr: [
    'Modèle réel', 'Réponse réelle', 'Variante de routage',
    'Variante de la même famille (souvent déploiement progressif ou palier)',
    'Autre famille de modèle',
    'Conforme', 'Changé dans la session', 'Changé dans ce tour',
    'Synchronisé avec le changement de compte', 'Changé sur le même compte',
    'Variante / écart de routage', 'Niveau de service', 'Modèle complet'
  ],
  ja: [
    '実際のモデル', '実際の応答モデル', 'ルーティング変種',
    '同一ファミリーの変種（段階配信やティア分けなど）',
    '別ファミリーモデル',
    '一致', 'セッション内で切替', 'このターンで切替',
    'アカウント切替と同期', '同一アカウント内で切替',
    'ルーティング変種/差異', 'サービス層', '完全なモデル名'
  ],
  ko: [
    '실제 모델', '실제 응답 모델', '라우팅 변형',
    '동일 계열 라우팅 변형 (주로 점진 배포 또는 등급 분기)',
    '다른 계열 모델',
    '일치', '세션 중 전환', '이 턴에서 전환',
    '계정 전환과 동기화', '동일 계정 내 전환',
    '라우팅 변형/차이', '서비스 등급', '전체 모델명'
  ],
  de: [
    'Tatsächliches Modell', 'Tatsächliche Antwort', 'Routing-Variante',
    'Variante derselben Familie (oft Rollout oder Stufe)',
    'Andere Modellfamilie',
    'Übereinstimmend', 'In Sitzung gewechselt', 'In diesem Zug gewechselt',
    'Mit Kontowechsel synchron', 'Innerhalb desselben Kontos gewechselt',
    'Routing-Variante/-Abweichung', 'Service-Stufe', 'Vollständiges Modell'
  ],
  es: [
    'Modelo real', 'Respuesta real', 'Variante de enrutamiento',
    'Variante de la misma familia (suele ser despliegue gradual o nivel)',
    'Otra familia de modelo',
    'Coincide', 'Cambiado en la sesión', 'Cambiado en este turno',
    'Sincronizado con cambio de cuenta', 'Cambiado en la misma cuenta',
    'Variante/diferencia de ruta', 'Nivel de servicio', 'Modelo completo'
  ],
  ru: [
    'Фактическая модель', 'Фактический ответ', 'Вариант маршрутизации',
    'Вариант того же семейства (обычно раскатка или уровень)',
    'Другое семейство моделей',
    'Совпадает', 'Переключено в сессии', 'Переключено в этом шаге',
    'Синхронно со сменой аккаунта', 'Переключено в том же аккаунте',
    'Вариант/отличие маршрута', 'Уровень сервиса', 'Полное имя модели'
  ],
  vi: [
    'Mô hình thực tế', 'Phản hồi thực tế', 'Biến thể định tuyến',
    'Biến thể cùng dòng (thường do triển khai thử hoặc phân tầng)',
    'Khác dòng mô hình',
    'Khớp', 'Đã chuyển trong phiên', 'Đã chuyển trong lượt này',
    'Cùng lúc đổi tài khoản', 'Chuyển trong cùng tài khoản',
    'Biến thể/khác biệt định tuyến', 'Mức dịch vụ', 'Mô hình đầy đủ'
  ],
  'pt-BR': [
    'Modelo real', 'Resposta real', 'Variante de roteamento',
    'Variante da mesma família (em geral lançamento gradual ou camada)',
    'Outra família de modelo',
    'Compatível', 'Alternado na sessão', 'Alternado neste turno',
    'Sincronizado com troca de conta', 'Alternado na mesma conta',
    'Variante/diferença de rota', 'Camada de serviço', 'Modelo completo'
  ],
  tr: [
    'Gerçek model', 'Gerçek yanıt modeli', 'Yönlendirme varyantı',
    'Aynı aile varyantı (genellikle kademeli dağıtım veya katman)',
    'Farklı model ailesi',
    'Eşleşiyor', 'Oturumda değişti', 'Bu turda değişti',
    'Hesap değişimiyle eşzamanlı', 'Aynı hesap içinde değişti',
    'Yönlendirme varyantı/farkı', 'Hizmet katmanı', 'Tam model adı'
  ],
  th: [
    'โมเดลจริง', 'โมเดลที่ตอบกลับจริง', 'รุ่นย่อยการกำหนดเส้นทาง',
    'รุ่นย่อยตระกูลเดียวกัน (มักเป็นการทยอยเปิดหรือแบ่งระดับ)',
    'คนละตระกูลโมเดล',
    'ตรงกัน', 'สลับระหว่างเซสชัน', 'สลับในรอบนี้',
    'ตรงกับการสลับบัญชี', 'สลับภายในบัญชีเดิม',
    'รุ่นย่อย/ความต่างเส้นทาง', 'ระดับบริการ', 'ชื่อโมเดลเต็ม'
  ]
};

export function modelRoutingUiEntries(language) {
  const list = translations[language];
  if (!list) return {};
  return Object.fromEntries(keys.map((key, index) => [key, list[index]]));
}
