# Team discussions with agents

Keep agent terminals separate. A participant can explicitly choose an existing authorized project session or start a new one from the discussion, preserving the project, topic and message reference. Typing a mention or receiving a synced message does not dispatch work. Give agents a way to reply with visible attribution through the existing project and author permissions. Exercise the picker and dispatch with synthetic sessions and ensure unrelated projects, unauthorized users and forged names are refused.

Choose an agent in the composer, then select **Post and ask**. The Team post stays in the current discussion, and the request goes to the selected session's Tether delivery queue. The picker lists live agents on this hub that the participant can address for this project. A new agent uses the local project's default available tool with delivery support.

The addressed session can pipe its answer into `st -P PROJECT team reply --at MESSAGE_ID`. Aico checks the dispatch, the current session generation, and the requester’s Team permissions. The reply retains the requester's signed author and shows the agent separately. Signed attribution remains attached across Team sync.
