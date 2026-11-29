/**
 * The phrase table behind the local matcher (FR-10).
 *
 * These are the ~30 command phrasings riders actually use, across English,
 * Hinglish, Tanglish and Kanglish. Matching these on-device costs no network
 * round trip, which is what makes NFR-01 (<=2.5s median) reachable - the
 * Gemini call is the exception, not the rule.
 *
 * `patterns` are matched whole (after normalisation); `keywords` are matched
 * as an unordered set, which survives a bad transcript far better.
 */

export const PHRASES = [
  // ---- next maneuver -----------------------------------------------------
  {
    tool: 'get_next_maneuver_details',
    args: { aspect: 'turn' },
    patterns: [
      'next turn', 'what is my next turn', 'where do i turn', 'which way',
      'left or right', 'where to turn', 'next turn kahan', 'agla turn kahan',
      'agla mod kahan', 'thirupu enga', 'enga thirupanum', 'epdi thirupanum',
      'munde elli tirugodu', 'turn elli',
      // NATIVE SCRIPT. Gemini transcribes spoken Tamil/Hindi/Kannada into
      // native script, so a romanised-only table never matches it - and the
      // model then guessed, routing “எவ்வளவு தூரம்” to repeat_last_utterance.
      'அடுத்த திருப்பம்', 'அடுத்த திருப்பம் எங்கே', 'எங்கே திருப்பது', 'திருப்பம் எங்கே',
      'अगला मोड़', 'अगला मोड़ कहाँ', 'कहाँ मुड़ना है', 'किधर मुडूँ',
      'ಮುಂದೆ ಎಲ್ಲಿ ತಿರುಗಬೇಕು', 'ಎಲ್ಲಿ ತಿರುಗಬೇಕು',
    ],
    keywords: [['next', 'agla', 'munde'], ['turn', 'mod', 'thirupu', 'tirugodu']],
  },
  // ---- "which way do I go" -----------------------------------------------
  // Same tool as the next turn, but none of the phrasings above cover it.
  // Reported from use: "kis taraf jaana hai?" matched nothing locally, so a
  // spurious keyword hit elsewhere decided the answer.
  {
    tool: 'get_next_maneuver_details',
    args: { aspect: 'turn' },
    patterns: [
      'which way', 'which way now', 'which way do i go', 'where do i go',
      'where to now', 'which side',
      'kis taraf', 'kis taraf jaana hai', 'kis taraf jana hai', 'kidhar jaana hai',
      'kidhar jana hai', 'kahan jaana hai', 'kidhar mudun', 'kidhar jau',
      'kaunsa rasta', 'konsa rasta',
      'enga pogaradhu', 'entha pakkam', 'yaava kade', 'yaava kadege',
      // Tamil "where". Reported from use: asking "where" in Tamil was not
      // recognised, so it escalated, the model declined, and the rider was
      // told to say it again - twice in a row for the same question.
      'enge', 'enga', 'enge pogonum', 'enga pogonum', 'enge poganum',
      'enge thirumbanum', 'enga thirumbanum', 'enge thirupanum',
      'எங்கே', 'எங்க', 'எங்கே போகணும்', 'எங்க போகணும்', 'எங்கே போகனும்',
      'எங்கே திரும்பணும்', 'எங்க திரும்பணும்', 'எங்கே திருப்பணும்',
      'எந்த பக்கம்', 'எந்த பக்கம் போகணும்', 'எந்த வழி',
      // Kannada "where"
      'elli', 'elli hogabeku', 'elli tirugabeku',
      'ಎಲ್ಲಿ', 'ಎಲ್ಲಿ ಹೋಗಬೇಕು', 'ಯಾವ ಕಡೆ',
      'किस तरफ', 'किधर जाना है', 'किधर मुडूँ', 'कहाँ जाना है',
    ],
    // Both groups must hit, which keeps this off "dusra rasta hai kya"
    // (alternatives) while still catching the direction questions.
    keywords: [['kidhar', 'taraf', 'kaunsa', 'konsa', 'which', 'pakkam', 'kade', 'enge', 'enga', 'elli'],
      ['jaana', 'jana', 'jau', 'mudun', 'rasta', 'raasta', 'way', 'side',
        'pogaradhu', 'pogonum', 'poganum', 'thirumbanum', 'hogabeku', 'tirugabeku']],
  },
  // ---- flyover (same tool, different aspect) ------------------------------
  {
    tool: 'get_next_maneuver_details',
    args: { aspect: 'flyover' },
    patterns: [
      'flyover', 'flyover or not', 'over or under', 'do i go over or under',
      'should i take the flyover', 'take the bridge or not', 'bridge or service road',
      'flyover mela keela', 'flyover melaya keelaya', 'mela keela',
      'flyover pe jau ya niche', 'upar ya niche', 'service road or flyover',
      'flyover mele kelage',
      // The UNDER side of the same question. Every pattern above names the
      // structure ("flyover", "bridge") or asks over-first ("over or under"),
      // so a rider who asks from underneath - "should i go under", "how far
      // is the underpass" - missed entirely, or worse, matched the generic
      // "how far" and was told the distance to the DROP.
      //
      // These have to be patterns rather than keywords. A containment match
      // scores 0.80 + 0.15 x cover, so any question containing "how far"
      // already scores 0.84 for get_trip_metadata, and a keyword hit caps at
      // 0.78 and can never outrank it. "how far is the flyover" only won by
      // 0.85 to 0.84 because "flyover" is a pattern too.
      'underpass', 'under pass', 'subway', 'under or over', 'should i go under',
      'do i go under', 'go under or over', 'under the bridge', 'under the flyover',
      'பாலம் மேலா கீழா', 'மேலா கீழா', 'फ्लाईओवर ऊपर या नीचे', 'ऊपर या नीचे',
    ],
    // Bare "under" is deliberately NOT here. It is an ordinary English
    // preposition, and with a single keyword group one hit is enough to fire,
    // so "will it take under ten minutes" would have been answered with
    // flyover advice. The distinctive nouns are safe; the preposition is not,
    // and it is covered by the explicit phrases above instead.
    keywords: [['flyover', 'bridge', 'mela', 'mele', 'upar',
      'underpass', 'subway', 'keela', 'keezha', 'kelage', 'niche', 'neeche'], []],
  },
  // ---- alternatives ------------------------------------------------------
  {
    tool: 'get_route_alternatives',
    args: {},
    patterns: [
      'faster route', 'is there a faster way', 'any shortcut', 'better route',
      'another way', 'alternate route', 'short cut irukka', 'vera vazhi irukka',
      'vera vazhi', 'dusra rasta hai kya', 'dusra rasta', 'koi aur rasta',
      'bere dari ideya', 'traffic irukka', 'traffic hai kya', 'traffic ide',
    ],
    keywords: [
      ['faster', 'shortcut', 'short', 'alternate', 'another', 'vera', 'dusra', 'bere'],
      ['route', 'way', 'rasta', 'vazhi', 'dari'],
    ],
  },
  // ---- trip metadata -----------------------------------------------------
  {
    tool: 'get_trip_metadata',
    args: { field: 'distance' },
    patterns: [
      'how far', 'how far is it', 'how much distance', 'distance remaining',
      'kitna door', 'kitna door hai', 'evlo dooram', 'innum evlo dooram',
      'estu doora', 'eshtu doora',
      'எவ்வளவு தூரம்', 'இன்னும் எவ்வளவு தூரம்', 'இன்னும் எவ்வளவு', 'தூரம் எவ்வளவு',
      'कितना दूर', 'कितना दूर है', 'और कितना दूर',
      'ಎಷ್ಟು ದೂರ', 'ಇನ್ನೂ ಎಷ್ಟು ದೂರ',
    ],
    keywords: [['far', 'distance', 'door', 'dooram', 'doora'], []],
  },
  {
    tool: 'get_trip_metadata',
    args: { field: 'eta' },
    patterns: [
      'how long', 'how long more', 'eta', 'what is my eta', 'how much time',
      'time to reach', 'kitna time', 'kitni der', 'evlo neram', 'eta enna',
      'innum evlo neram', 'eshtu time',
      'எவ்வளவு நேரம்', 'இன்னும் எவ்வளவு நேரம்', 'कितना समय', 'कितनी देर', 'ಎಷ್ಟು ಸಮಯ',
    ],
    keywords: [['long', 'eta', 'neram', 'der'], []],
  },
  {
    tool: 'get_trip_metadata',
    args: { field: 'traffic' },
    patterns: ['how is the traffic', 'traffic ahead', 'traffic level', 'is there traffic'],
    keywords: [['traffic'], ['ahead', 'how', 'level']],
  },
  {
    tool: 'get_trip_metadata',
    args: { field: 'fare' },
    patterns: [
      'what is my fare', 'how much fare', 'trip fare', 'how much will i get',
      'kitna milega', 'evlo kaasu', 'fare enna', 'eshtu hanaa',
      'எவ்வளவு காசு', 'காசு எவ்வளவு', 'कितना मिलेगा', 'कितना भाड़ा', 'ಎಷ್ಟು ಹಣ',
    ],
    keywords: [['fare', 'kaasu', 'milega', 'hanaa', 'money', 'rupees'], []],
  },
  // ---- distance to home --------------------------------------------------
  {
    tool: 'compare_destination_to_home',
    args: {},
    patterns: [
      'how far is this from home', 'distance from home', 'how far from my house',
      // Found by the routing eval: "after this how far do i have to ride back"
      // was answered with the TRIP distance, because "how far" is a pattern of
      // its own and matched confidently. A rider asking how far they have to
      // ride BACK is asking about home, whether or not they say the word.
      'how far do i have to ride back', 'how far to ride back', 'how far back',
      'how far is the ride back', 'ride back home', 'how far back home',
      // "how far" is a pattern of its own and was winning these outright.
      'how far is house', 'how far is my house', 'how far is home',
      'how far is my home', 'how far to house', 'how far to home',
      'where is home', 'where is my house', 'where is house',
      'is the drop near my house', 'near home', 'drop to home distance',
      'ghar se kitna door', 'ghar kitna door', 'veetukku evlo dooram',
      'veetla irundhu evlo dooram', 'manege estu doora', 'home se kitna door',
      'வீட்டுக்கு எவ்வளவு தூரம்', 'வீட்டிலிருந்து எவ்வளவு தூரம்',
      'घर से कितना दूर', 'घर कितना दूर', 'ಮನೆಗೆ ಎಷ್ಟು ದೂರ',
    ],
    keywords: [
      ['home', 'house', 'ghar', 'veedu', 'veetukku', 'veetla', 'mane', 'manege'],
      [],
    ],
  },
  // ---- local time --------------------------------------------------------
  {
    tool: 'get_local_time',
    args: {},
    patterns: [
      'what time is it', 'what is the time', 'time now', 'current time',
      'kitne baje', 'kya time hua', 'time enna', 'enna mani', 'mani enna',
      'yeshtu hotthu', 'time eshtu',
    ],
    keywords: [['time', 'baje', 'mani', 'hotthu'], []],
  },
  {
    tool: 'get_local_time',
    args: { includeArrival: true },
    patterns: [
      'what time will i reach', 'when will i reach', 'arrival time',
      'kitne baje pahunchunga', 'eppo poituven', 'yavaga talpothini',
    ],
    keywords: [['reach', 'arrival', 'pahunchunga', 'poituven'], []],
  },
  // ---- repeat ------------------------------------------------------------
  {
    tool: 'repeat_last_utterance',
    args: {},
    patterns: [
      'repeat', 'say again', 'say that again', 'what did you say', 'come again',
      'repeat that', 'phir se bolo', 'dobara bolo', 'kya bola', 'marubadiyum sollu',
      'onnum puriyala', 'theriyala', 'matte helu', 'innondhu sala helu',
    ],
    keywords: [['repeat', 'again', 'bolo', 'sollu', 'helu', 'puriyala'], []],
  },
];

/** Spoken cancellations - FR-19. Handled before any tool matching. */
/**
 * Whole-utterance dismissals - FR-19.
 *
 * Matched against the ENTIRE utterance, not token by token, because these are
 * multi-word and a loose token match would cancel on "forget the flyover, where
 * do I turn". A rider saying any of these wants to be left alone; before these
 * existed, "never mind" was not a cancellation at all and looped forever.
 */
export const CANCEL_PHRASES = [
  'never mind', 'nevermind', 'forget it', 'forget that', 'leave it', 'skip it',
  'let it be', 'not now', 'no need', 'dont worry', 'do not worry', 'its fine',
  'that is fine', 'thats fine', 'all good', 'im good', 'i am good',
  // hi / ta / kn equivalents riders actually use
  'rehne do', 'rahne do', 'chod do', 'chhod do', 'koi baat nahi', 'kuch nahi',
  'vittu vidu', 'vittudunga', 'onnum illa', 'ondhu illa', 'bittu bidu',
  // NATIVE SCRIPT. A rider dismissing the app in their own language is often
  // transcribed in native script; without these, "நிறுத்து" or "रहने दो" was not a
  // cancellation at all and fell into the loop this list exists to prevent.
  'ஒண்ணும் இல்ல', 'ஒன்றும் இல்லை', 'வேண்டாம் விடு',   // ta
  'रहने दो', 'छोड़ दो', 'छोड दो', 'कोई बात नहीं', 'कुछ नहीं',  // hi
  'ಬಿಟ್ಟು ಬಿಡು', 'ಏನೂ ಇಲ್ಲ', 'ಬೇಡ ಬಿಡು',               // kn
];

/**
 * "I don't know" is not a refusal.
 *
 * Found by the confirm eval: "pata nahi" was read as NO, because it is two
 * tokens and one of them is "nahi". A rider who does not know the answer has
 * not refused anything - treating it as a no throws away the question they
 * were being asked about. These fall through to the model instead, which
 * answers "unclear", and the app re-prompts.
 */
export const DONT_KNOW = [
  'pata nahi', 'pata nahin', 'patha nahi', 'nahi pata', 'malum nahi',
  'theriyala', 'theriyadhu', 'theriyathu', 'gottilla', 'gothilla',
  'dont know', 'do not know', 'i dont know', 'no idea', 'not sure',
  'पता नहीं', 'तेरियला', 'ತೆರಿಯಲ', 'ಗೊತ್ತಿಲ್ಲ', 'தெரியல', 'தெரியாது',
];

export const CANCEL_WORDS = [
  // "wait" was here and should not have been. It means "hold on", not "no" -
  // the confirm eval expects `unclear`, and reading it as a refusal discards
  // the pending question instead of pausing for the rider.
  'no', 'nope', 'cancel', 'stop', 'illa', 'illai', 'nahi', 'nahin',
  'ruko', 'venaam', 'vendaam', 'beda', 'alla',
  'nothing', 'chodo', 'vittudu', 'vidu', 'bidu', 'bere',
  // NATIVE SCRIPT single words, same reason as CANCEL_PHRASES below.
  'விடு', 'விட்டுடு', 'பரவாயில்லை', 'நிறுத்து', 'இல்ல', 'போதும்',  // ta
  'छोडो', 'रुक', 'बस', 'नही',                                        // hi
  'ನಿಲ್ಲಿಸು', 'ಸಾಕು', 'ಬಿಡು',                                 // kn
  // NATIVE SCRIPT. A rider answering in Tamil, Hindi or Kannada is often
  // transcribed in the native script, not romanised - the romanised spellings
  // above then never match, and the rider's "no" is silently ignored.
  'இல்லை', 'வேண்டாம்',           // ta: illai, vendaam
  'नहीं', 'नही', 'रुको', 'बस',       // hi: nahin, nahi, ruko, bas
  'ಇಲ್ಲ', 'ಬೇಬಾರ್ಭ', 'ಬೇಡ',    // kn: illa, beda
];

/** Spoken confirmations - FR-26. Only these carry out a state change. */
export const CONFIRM_WORDS = [
  'yes', 'yeah', 'yep', 'ok', 'okay', 'sure', 'do it', 'haan', 'haa', 'ha',
  'sari', 'seri', 'aama', 'aamaam', 'howdu', 'go ahead',
  // Readback confirmation invites agreement with a STATEMENT ("Did you say
  // how far?"), not permission for an action, so riders answer with these
  // rather than with "yes" - and a rider whose "correct" is ignored has to
  // repeat the whole question, which is exactly what the feature exists to avoid.
  'correct', 'right', 'thats right', 'that is right', 'exactly', 'currect',
  'sari sari', 'aan', 'aanu', 'hudu', 'theek hai', 'thik hai', 'bilkul',
  // NATIVE SCRIPT, for the same reason as CANCEL_WORDS above. A readback that
  // refuses a rider's own-language "yes" forces them to re-ask the whole
  // question in English, which defeats the point of the feature entirely.
  'ஆமாம்', 'ஆம்', 'சரி', 'சரியானது',   // ta: aamaam, aam, sari, sariyaanathu
  'हाँ', 'हां', 'ठीक', 'ठीक है', 'सही', 'बिल्कुल',  // hi: haan, theek, theek hai, sahi, bilkul
  'ಹೌದು', 'ಸರಿ', 'ಸರಿಯಾದು',       // kn: howdu, sari, sariyaadu
];
