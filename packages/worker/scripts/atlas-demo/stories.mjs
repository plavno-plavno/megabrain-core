// Only fictional records. The last @Atlas mention in a thread requests a live reply.
export const spaces = {
  pilot: {
    title: "Customer Success",
    description: "Pilot adoption, onboarding and customer feedback",
    files: {
      "Pilot adoption.csv": `Week,Invited teams,Activated teams,Activation rate
1,60,30,50%
2,60,39,65%
3,60,48,80%`,
      "Interview notes.md": `# Pilot interviews

We spoke to six of the twelve teams still waiting to activate.

- Three need their IT admin to approve access.
- Two need help importing the first project.
- One has a training session booked for Thursday.

These are six interviews. We have no feedback yet from the other six teams.`,
    },
    topics: [
      ["Onboarding interviews",
        ["sam", "I spoke with six teams that haven’t activated yet. Access approval came up most often.", ["Interview notes.md"]],
        ["mia", "I’ll send the three admins our permissions guide. Can we offer an import clinic to the other two teams that asked for help?"],
        ["alex", "Yes. I’ll host it on Thursday and check activation again on Friday."]],
      ["What changed in week three?",
        ["alex", "The pilot group stayed at 60 teams. We kept the definition of activation the same throughout.", ["Pilot adoption.csv"]],
        ["mia", "@Atlas Our pilot went from 39 to 48 active teams out of 60. How many more teams activated, and how many more would get us to 90%? Use only these figures."]],
    ],
  },
  supply: {
    title: "Operations",
    description: "Shipment capacity and delivery planning",
    files: {
      "Allocation.csv": `Region,Requested,Reserved,Unfilled
North,400,400,0
West,350,300,50
South,250,200,50`,
      "Dispatch plan.md": `# Atlas dispatch plan

## First shipment

**900 units** reserved. The carrier is holding a collection slot for 13 May until noon on 9 May.

## Contingency

A second shipment could carry up to **100 units**. Stock has not been released. Sam Rivera will check availability on 10 May. Do not promise a second delivery date yet.`,
    },
    topics: [
      ["Carrier booking",
        ["sam", "The carrier can hold our slot until noon on 9 May. We have enough stock for the first truck.", ["Dispatch plan.md"]],
        ["alex", "Please confirm the 900 units first. Keep the extra 100 separate until the warehouse releases them."],
        ["sam", "I’ll check stock on 10 May. I’ll leave the second delivery date open."]],
      ["Regional allocation",
        ["mia", "Before I brief the regional leads, I want to check which orders we can fill in full.", ["Allocation.csv"]],
        ["sam", "@Atlas Using the allocation sheet, show the shortfall by region and the overall fill rate. Keep it to three lines.", ["Allocation.csv"]]],
    ],
  },
  launch: {
    title: "Atlas Launch",
    description: "Campaign brief, partner preview and delivery decision",
    files: {
      "Partner preview.md": `# Partner preview

**8 May · 10:00–10:20 UTC**

| Time | Topic | Owner |
| --- | --- | --- |
| 10:00 | Welcome and pilot highlights | Mia |
| 10:05 | Product walkthrough | Alex |
| 10:15 | Questions and next steps | Sam |

Keep the session focused on the preview. Delivery dates require separate approval.`,
      "Campaign brief.md": `# Atlas launch

**Marketing · Draft 3 · 6 May**

## Proposed announcement

“Atlas deliveries start on **12 May**. Reserve your first shipment through your partner portal.”

## Release checklist

- Mia Chen prepares the partner copy.
- Sam Rivera confirms the earliest customer delivery date.
- Alex Lee approves the final wording.

The campaign slot is booked. The delivery date still needs approval.`,
      "Delivery schedule.csv": `Milestone,Date,Status,Owner
Stock reserved,8 May,Confirmed,Warehouse
Carrier collection,13 May,Provisional,Sam Rivera
First customer delivery,15 May,Earliest estimate,Sam Rivera
Second shipment,TBD,Awaiting stock,Warehouse`,
    },
    topics: [
      ["Partner preview agenda",
        ["mia", "The partner preview is on 8 May. I’ve put together a 20-minute agenda.", ["Partner preview.md"]],
        ["alex", "I’ll run the walkthrough. Let’s leave the last five minutes for questions."],
        ["sam", "I’ll take delivery questions. We can talk about the process while the date is under review."]],
      ["Can we promise delivery on 12 May?",
        ["mia", "Marketing has booked the campaign. Our draft says customers will get Atlas on 12 May.", ["Campaign brief.md"]],
        ["sam", "The carrier can collect on 13 May at the earliest. Here’s the latest schedule.", ["Delivery schedule.csv"]],
        ["alex", "@Atlas Compare the brief and the schedule. Can we publish the date? Give us a safer line for partners and name the person who should confirm delivery.", ["Campaign brief.md", "Delivery schedule.csv"]]],
    ],
  },
};
