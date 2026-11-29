/**
 * The 6 tool declarations from FR-14, in the Gemini Interactions API shape:
 * flat objects with { type, name, description, parameters } - there is NO
 * nested `function:` key in this API.
 *
 * The model ONLY picks the tool and its arguments. The backend runs it
 * (tools/execute.js) and builds the spoken reply from a template.
 */

export const toolDeclarations = [
  {
    type: 'function',
    name: 'get_next_maneuver_details',
    description:
      'The next turn or maneuver on the current route. Use for "what is my next turn", ' +
      '"where do I turn", "left or right", and for flyover questions like ' +
      '"flyover mela-a keela-a", "do I go over or under", "take the bridge or not".',
    parameters: {
      type: 'object',
      properties: {
        aspect: {
          type: 'string',
          enum: ['turn', 'flyover'],
          description:
            'Use "flyover" when the rider asks whether to go over or under a flyover/bridge. ' +
            'Otherwise "turn".',
        },
      },
      required: ['aspect'],
    },
  },
  {
    type: 'function',
    name: 'get_route_alternatives',
    description:
      'Faster or alternative routes to the drop. Use for "is there a faster way", ' +
      '"any shortcut", "traffic irukka", "better route". Rerouting changes state, so the ' +
      'reply asks the rider to confirm before anything changes.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    type: 'function',
    name: 'get_trip_metadata',
    description:
      'Facts about the current trip: distance remaining, ETA, traffic level, fare and ride ' +
      'status. Use for "how far", "how long more", "kitna door", "what is my fare", "ETA enna".',
    parameters: {
      type: 'object',
      properties: {
        field: {
          type: 'string',
          enum: ['eta', 'distance', 'traffic', 'fare', 'status', 'all'],
          description: 'Which fact the rider asked for. Use "all" for a general trip question.',
        },
      },
      required: ['field'],
    },
  },
  {
    type: 'function',
    name: 'compare_destination_to_home',
    description:
      'Road distance from the current drop point to the rider saved Home. Use for ' +
      '"how far is this from home", "veetukku evlo dooram", "ghar se kitna door", ' +
      '"is the drop near my house". Riders ask this to decide whether to take a trip.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    type: 'function',
    name: 'get_local_time',
    description:
      'The current local time, and optionally the clock time of arrival at the drop. ' +
      'Use for "what time is it", "time enna", "kitne baje", "when will I reach".',
    parameters: {
      type: 'object',
      properties: {
        includeArrival: {
          type: 'boolean',
          description: 'True when the rider asked what time they will arrive.',
        },
      },
      required: [],
    },
  },
  {
    type: 'function',
    name: 'repeat_last_utterance',
    description:
      'Repeat the last thing that was spoken to the rider. Use for "repeat", "say again", ' +
      '"what did you say", "onnum puriyala", "phir se bolo". Never changes any state.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];

export const TOOL_NAMES = toolDeclarations.map((t) => t.name);

/**
 * The system instruction for the tool-routing model. Deliberately narrow: the
 * model's only job is choosing a tool, never composing the rider's answer.
 */
/**
 * It used to say "Always call exactly one tool", and did exactly that: "my bike
 * is making a strange noise" and "what is the capital of France" both came back
 * as get_next_maneuver_details and were spoken to the rider as a confident turn
 * instruction.
 *
 * It also made FR-18's low-confidence signal unreachable - "the model chose no
 * tool" cannot happen if the model is forbidden from choosing no tool.
 *
 * The safety preference is kept, but scoped to questions that ARE about the
 * ride. Declining is now a valid outcome, and the one the state machine reads
 * as low confidence.
 */
export const ROUTER_SYSTEM = [
  'You route a motorbike rider\'s spoken question to one tool.',
  'The rider is riding in Chennai traffic and cannot look at a screen.',
  'Speech is Indian-accented English or code-mixed Hinglish, Tanglish or Kanglish,',
  'often transcribed imperfectly through a noisy helmet microphone.',
  'Never write a reply yourself - the backend does that.',
  'FIRST decide whether the rider actually asked for something.',
  'A fragment that is not a request - a bare place name on its own ("Anna Salai"),',
  'a greeting, a filler word, or half a sentence - is NOT a question. Call NO tool.',
  'A rider muttering a street name is not asking to be navigated to it.',
  'Only once it IS a request: if it is about the ride - the route, the turn,',
  'distance, time, fare, traffic, or home - call exactly one tool, and when the',
  'CHOICE BETWEEN TOOLS is ambiguous prefer the one that keeps the rider safest:',
  'get_next_maneuver_details. That preference settles WHICH tool to call; it never',
  'turns a non-question into a call.',
  'If the request is not about the ride at all (the bike itself, the rider\'s body,',
  'general knowledge, conversation), call NO tool. A wrong confident answer at speed',
  'is worse than saying nothing.',
].join(' ');
