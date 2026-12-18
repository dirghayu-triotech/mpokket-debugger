// QA reference rules (from the QA team's sheet): the standard the judge uses to decide
// whether a tag is right. Lab-owned and trusted, unlike qaglobalrules from the database,
// which is shown to the judge only as data (what the engine was given).

export const REFERENCE_RULES = {
  version: "2026-12-17",
  speakerTypes: [
    {
      key: "CUSTOMER (ACTUAL USER)",
      definition: "The actual borrower/customer who has taken the loan and speaks as self about their loan, payment, account, or repayment ability. If another person initially receives the call but the borrower/customer later joins or converses during the same call about their own loan/payment/account, classify as CUSTOMER (ACTUAL USER). Do not classify as actual user only because of salutations like sir, madam, ma'am, ji, hello, or because the agent speaks a customer name.",
      examples: []
    },
    {
      key: "THIRD PERSON (RELATED)",
      definition: "A non-borrower who clearly confirms they know or are connected to the customer, including family, friend, neighbour, workplace/college contact, ex-colleague, acquaintance, or any person who confirms they can contact, inform, conference, forward message/link, arrange payment, or otherwise help the borrower. Review the complete transcript chronologically. An initial statement such as 'this is not my number' does not by itself establish unrelatedness. If later receiver/customer-side speech discusses the borrower's payment/status, says they can contact or inform the borrower, considers conference, or discusses arranging payment, that later positive evidence overrides the initial denial and the result is THIRD PERSON (RELATED). A receiver's own statement that the borrower obtained, used, or fraudulently accessed an OTP from the receiver's phone is also direct connection evidence and should be classified as THIRD PERSON (RELATED), even if the receiver denies ongoing communication. This applies only to the receiver's own confirmed account; an agent's OTP/alternate-number claim alone remains insufficient. Phrases such as 'unhi ke number par lagakar dekho' and discussion of when the borrower can pay are positive contact/help context. Cite the strongest later customer-side evidence. Classify as THIRD PERSON (RELATED) only when the receiver/customer-side speech provides positive relationship/contact/help evidence. Agent-side statements such as alternate number, OTP verified number, CRM details, borrower details, previous-call claims, or requests to inform/conference must not be used by themselves to classify the receiver as related. If the receiver initially denies knowing the borrower but later clearly confirms knowing, relation, contact ability, inform ability, conference ability, help ability, or unauthorized OTP access/use by the borrower, then classify as THIRD PERSON (RELATED).",
      examples: [
        "If the customer says, \"He is not my friend, but he is my friend's friend,\" treat the receiver as Related.",
        "If the customer says, \"I will check with someone,\" treat the receiver as Related.",
        "If the customer says, \"I might know him,\" treat the receiver as Related."
      ]
    },
    {
      key: "THIRD PERSON (UNRELATED)",
      definition: "A non-borrower who clearly says wrong number, new SIM/eSIM, unknown person, does not know/recognize the borrower, or says the number was recently acquired/recycled, with no later customer-side relationship/contact/help evidence and no later borrower participation. A receiver's own confirmed statement that the borrower obtained or used an OTP from the receiver's phone is direct connection evidence, even when described as fraud; do not classify that case as unrelated solely because the receiver denies ongoing communication. Mixed diarization alone, silence, lack of a customer-labelled segment, or an automated IVR/hold announcement is not evidence of unrelatedness. Review the complete transcript before deciding: an initial denial such as 'this is not my number' must not be used alone when later receiver speech discusses the borrower's payment/status, contact, informing, conference, arranging payment, or unauthorized OTP access/use by the borrower. In that case classify as THIRD PERSON (RELATED). Classify as THIRD PERSON (UNRELATED) only when the denial remains the final customer-side outcome and there is no later customer-side relationship/contact/help or receiver-confirmed OTP-access evidence. OTP verified alternate number, CRM details, borrower details, agent KYC questions, previous-call claims, or agent insistence that the receiver must know the borrower are not proof of relatedness.",
      examples: []
    }
  ],
  // need: "required" (default) | "when required" | "optional". Sheet review notes are applied:
  // 0-7 needs no payment link; 08-14 drops the credit-limit decrease; T&C is "when required"; 15-30 credit-limit decrease is optional.
  buckets: [
    { key: "0-7", minDays: 0, maxDays: 7,
      benefits: ["On-call repayment can help profile update and may improve credit-limit chances up to ₹50,000 / ₹2 lakh.", "Clearing overdue can help keep CIBIL intact and improve future borrowing ability."],
      consequences: [{ text: "Auto-pay/DPD extra charges may be added where applicable." }, { text: "Delay can impact CIBIL and future borrowing." }, { text: "Further delay may increase penalty/charges and affect profile health." }],
      links: [], note: "Payment link not required." },
    { key: "08-14", minDays: 8, maxDays: 14,
      benefits: ["Credit-limit increase chance up to ₹50,000 after timely/current repayment.", "Possible BHIM UPI discount/cashback or Paytm UPI cashback/voucher where applicable."],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact can create difficulty for future loans/emergency borrowing." }, { text: "Terms and conditions were agreed during loan processing.", need: "when required" }],
      links: ["Payment link"], note: "Credit-limit decrease is not a consequence in this bucket." },
    { key: "15-30", minDays: 15, maxDays: 30,
      benefits: ["Credit-limit increase chance up to ₹50,000 after repayment.", "Possible UPI/payment cashback/discount where applicable."],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact and future loan difficulty." }, { text: "Terms and conditions were agreed during loan processing.", need: "when required" }, { text: "Credit limit can decrease if payment is delayed.", need: "optional" }],
      links: ["Payment link", "I agree link"] },
    { key: "30-60", minDays: 31, maxDays: 60, benefits: [],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact and higher-interest/future-loan difficulty." }, { text: "Credit limit decrease/block risk." }, { text: "Recovery notice soft copy may be active on profile." }],
      links: ["Payment link", "I agree link", "Recovery notice (if pitched)"] },
    { key: "60-90", minDays: 61, maxDays: 90, benefits: [],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact and future borrowing difficulty." }, { text: "Terms and conditions reminder where relevant." }, { text: "Recovery notice soft copy." }, { text: "Collection team/field visit risk with recovery notice hardcopy." }],
      links: ["Payment link", "I agree link", "Recovery notice on RMN", "Recovery envelope on alternate number", "Recovery team visit link on RMN"] },
    { key: "91-120", minDays: 91, maxDays: 120, benefits: [],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact and future borrowing difficulty." }, { text: "Recovery notice and collection team visit." }, { text: "90+ DPD write-off risk." }, { text: "110+ DPD near write-off risk and future loan/credit-card difficulty." }],
      links: ["Payment link", "I agree link", "Recovery notice on RMN", "Recovery envelope on alternate number", "Recovery team visit link on RMN"] },
    { key: "121-180", minDays: 121, maxDays: 180, benefits: [],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact." }, { text: "Recovery notice and collection team visit." }, { text: "Write-off already applied / write-off impact risk for 121-140+ DPD." }, { text: "Future loan, credit card, or credit facility difficulty." }],
      links: ["Payment link", "I agree link", "Recovery notice on RMN", "Recovery envelope on alternate number", "Recovery team visit link on RMN"] },
    { key: "181-onwards", minDays: 181, maxDays: null, benefits: [],
      consequences: [{ text: "Penalty charges increase day by day." }, { text: "CIBIL impact and future borrowing difficulty." }, { text: "Recovery notice and collection team visit." }],
      links: ["Payment link", "I agree link", "Recovery notice on RMN", "Recovery envelope on alternate number", "Recovery team visit link on RMN"] }
  ],
  // Every rebuttal applies in an OR condition: any one of the listed actions satisfies it.
  objections: [
    { group: "Ability to pay", name: "Financial hardship / no money", trigger: "The customer says they have financial hardship or no money.", rebuttal: "Acknowledge the issue, explain penalty/interest increase, and ask to arrange funds through savings, friends, or family." },
    { group: "Ability to pay", name: "Salary not credited / business closed", trigger: "The customer says their salary is not credited or their business is closed.", rebuttal: "Acknowledge hardship, refer salary date where applicable, explain CIBIL/future-loan impact, and ask to arrange/pay today." },
    { group: "Ability to pay", name: "Needs more time", trigger: "The customer asks for more time to pay.", rebuttal: "Acknowledge but explain delay increases pressure/penalty; ask to arrange whatever is possible now." },
    { group: "Ability to pay", name: "Job loss", trigger: "The customer says they lost their job.", rebuttal: "Acknowledge, ask when the job was lost, refer onboarding/call history where applicable, explain impact, and suggest savings/friends/family help." },
    { group: "Ability to pay", name: "Medical / hospital / accident / death", trigger: "The customer clearly states hospitalization, an accident, a serious medical emergency, active treatment, the user's death or a family member's death.", rebuttal: "Apply this category only for those clear statements. Vague statements such as 'tabiyat kharab thi', 'health issue tha', 'ghar par tha' or temporary inability to work are not this category, and do not need medical proof, documents or support-email guidance. When the customer clearly expresses inability to pay, evaluate financial hardship/no money; when the customer clearly says they lost employment, evaluate job loss." },
    { group: "Ability to pay", name: "Outside, will pay later", trigger: "The customer says they are outside and will pay later.", rebuttal: "Inform the customer that they can pay from their phone, so being outside is not an issue." },
    { group: "Payment method", name: "App / device issue", trigger: "The customer says the app is not working or there is an issue with the device.", rebuttal: "Ask to refresh/open the app, send the payment link, suggest another device/friends/family device, or a cyber cafe/online shop." },
    { group: "Payment method", name: "Bank account issue", trigger: "The customer says their bank account is blocked, frozen, not working or has any issue.", rebuttal: "Suggest paying from someone else's account, from another bank account, or from an online cafe or shop." },
    { group: "Payment method", name: "UPI issue", trigger: "The customer says their UPI is not working or has any issue.", rebuttal: "Suggest paying by debit card, from someone else's account, from an alternative bank account or UPI, or from a cyber cafe or shop." },
    { group: "Payment method", name: "Internet issue", trigger: "The customer says their internet is not working or there is no network on the phone.", rebuttal: "Suggest using a hotspot and paying now, or sharing the link to someone else's phone; if they still can't pay, ask them to pay from a cyber cafe or shop." },
    { group: "Payment method", name: "Autopay not deducted", trigger: "The customer says the amount was not deducted by autopay, or asks why.", rebuttal: "Explain a possible technical glitch and ask for real-time on-call payment while the agent assists." },
    { group: "Dispute", name: "Amount debited / payment claim / failed payment", trigger: "The customer says the amount was debited, claims payment, or reports a failed payment.", rebuttal: "Refer repayment/payment failure history, ask for transaction details/bank statement to support@mpokket.com, and explain the outstanding remains until confirmation." },
    { group: "Dispute", name: "Loan not received", trigger: "The customer says they did not receive the loan amount from mPokket.", rebuttal: "Ask application/date/account details, refer disbursement date, loan amount, bank account name, last four bank digits, and request a passbook/statement screenshot." },
    { group: "Dispute", name: "Did not take loan", trigger: "The customer says they did not take a loan from mPokket.", rebuttal: "Refer verification such as KYC, OTP, Aadhaar/PAN, bank verification, loan agreement, and bank transfer; offer a secure proof/escalation path." },
    { group: "Waiver / settlement", name: "100% penalty waiver / discount demand", trigger: "The customer wants a 100% penalty waiver or discount.", rebuttal: "State a 100% waiver is not possible as per policy/T&C; offer the maximum available waiver/discount only with on-call payment." },
    { group: "Waiver / settlement", name: "Refusal to pay / settlement request", trigger: "The customer asks for a settlement or settlement amount, or refuses to pay.", rebuttal: "Explain company policy/T&C, offer the maximum discount if available with on-call payment, and state settlement is not provided/not good for CIBIL where applicable." },
    { group: "Waiver / settlement", name: "Write-off question", trigger: "The customer asks why 'Written Off' shows in CIBIL, whether it is removed after payment, or anything else about write-off.", rebuttal: "Explain credit bureau/CIBIL impact, future credit difficulty, possible higher interest, recovery continuation, and guide clearing dues." },
    { group: "Waiver / settlement", name: "New loan / credit limit / Prime loan query", trigger: "The customer asks about a new loan, Prime Loan or their credit limit.", rebuttal: "Give only conditional process guidance. For credit limit/Prime Loan, mentioning ₹50,000 or ₹2 lakh as a possible benefit is acceptable if not guaranteed. Do not guarantee instant approval or a new loan." },
    { group: "Third party", name: "Someone else answered and does not know the user", trigger: "The receiver says they do not know the user, or someone else answered the call.", rebuttal: "Ask SIM usage/purchase date, refer previous interaction/tagging, ask KYC details such as parent name/address/company/college/business, and provide a proof path where required.", note: "Ask SIM usage/SIM purchase date, refer previous history, explain the 90-day / telecom 3-month reissue relevance, complete KYC using address/parents/company/college/business, share the support proof path, request conference/customer connection where applicable. If the call is connected on the user's alternate number, the agent should give the user's registered number and ask the receiver to arrange a conference call with the user." },
    { group: "Third party", name: "Known person answered", trigger: "Another person received the call but knows the actual customer.", rebuttal: "Ask relation, request handover/conference/emergency contact, ask if they can pay on behalf, and inform relevant consequences/discount." },
    { group: "Third party", name: "Related third party asks why the user got a loan / not to lend again", trigger: "Another person asks why the loan was given to the actual user, or asks not to give the user any loan in future.", rebuttal: "Sir, as per RBI guidelines the user is 18+ and has all the valid documents to take a loan, so we provided the loan. As he is not contactable, we request you to please connect us with the user." }
  ],
  dispositions: [
    { group: "Payment outcome", name: "Promised to pay", definition: "Actual user clearly commits to payment today or tomorrow only, including same-day/tomorrow time or agreeing to pay during the call." },
    { group: "Payment outcome", name: "Will pay in few days", definition: "Actual user gives a definite future payment timeline after tomorrow, such as in a few days, within 10 days, next week/month, or a specific later date. This applies only when the definite timeline remains the latest substantive payment outcome; a later vague or withdrawn statement supersedes it." },
    { group: "Payment outcome", name: "Will inform to pay", definition: "Customer gives vague payment intent without exact time, or a related third party agrees to relay payment information, help conference, arrange payment, forward link/message, or inform the borrower. If an actual user first gives a definite future commitment but later changes to or ends with a vague statement such as 'main dekhta hoon', 'koshish karunga', or 'baad mein bataunga', use the latest vague outcome and tag Will inform to pay." },
    { group: "Payment outcome", name: "Already paid", definition: "Call connected to user, overdue amount reflects 0, user confirms payment already made, and recent payment details are visible in repayment history." },
    { group: "Payment outcome", name: "Payment in process", definition: "User says payment is already made but payment status is still in progress on their end." },
    { group: "Payment outcome", name: "Customer claims payment made", definition: "User says payment has already been made from their end but the system still shows due/overdue." },
    { group: "Payment outcome", name: "Refused to pay", definition: "User refuses full loan/payment, wants charge removal, principal-only payment, settlement, or pays only if a 100% waiver is given." },
    { group: "Contact outcome", name: "Someone Else Answered", definition: "Non-borrower explicitly does not know/recognize the user or confirms no connection, including new SIM/wrong number where unrelated is clearly established." },
    { group: "Contact outcome", name: "Language Barrier", definition: "Conversation cannot continue because the language is not understood." },
    { group: "Contact outcome", name: "Hung Up", definition: "Call disconnects immediately, receiver remains unresponsive, or conversation cannot proceed due to no meaningful response before disconnect. This is low priority and must not override meaningful conversation/payment/PTP/objection signals." },
    { group: "Escalation / risk", name: "Abusive User", definition: "Receiver uses abusive/offensive language." },
    { group: "Escalation / risk", name: "Will take legal Action", definition: "User says calls are disturbing and warns of legal action." },
    { group: "Escalation / risk", name: "Will complain RBI", definition: "User threatens an RBI complaint." },
    { group: "Escalation / risk", name: "User threatened to commit suicide", definition: "User expresses a suicidal thought/threat." },
    { group: "Escalation / risk", name: "Medical Emergency", definition: "User or a family member is hospitalized or facing a medical emergency." },
    { group: "Escalation / risk", name: "Demise in family", definition: "Someone in the user's family passed away." },
    { group: "Escalation / risk", name: "User Passed Away", definition: "Family/known person says the user is no longer alive." }
  ]
};

/** The rules as text for the judge's system prompt. */
export function referenceRulesText(r = REFERENCE_RULES) {
  const L = [`<qa_reference_rules version="${r.version}">`, "## Speaker classification"];
  for (const s of r.speakerTypes) {
    L.push(`- ${s.key}: ${s.definition}`);
    for (const e of s.examples) L.push(`  Example: ${e}`);
  }
  L.push("", "## Overdue bucket: benefits, consequences and links the agent must give (bucket = DPD range)");
  for (const b of r.buckets) {
    L.push(`- ${b.key} (${b.maxDays === null ? `${b.minDays}+` : `${b.minDays}-${b.maxDays}`} days)`);
    L.push(`  Benefits: ${b.benefits.length ? b.benefits.join(" ") : "none"}`);
    L.push(`  Consequences: ${b.consequences.map(c => c.need && c.need !== "required" ? `${c.text} (${c.need})` : c.text).join(" ")}`);
    L.push(`  Links: ${b.links.length ? b.links.join("; ") : "none required"}${b.note ? `. Note: ${b.note}` : ""}`);
  }
  L.push("", "## Objections and the expected rebuttal (any one listed action satisfies it: OR condition)");
  for (const o of r.objections) L.push(`- ${o.name}. When: ${o.trigger} Expected: ${o.rebuttal}${o.note ? ` Also: ${o.note}` : ""}`);
  L.push("", "## Dispositions");
  for (const d of r.dispositions) L.push(`- ${d.name}: ${d.definition}`);
  L.push("</qa_reference_rules>");
  return L.join("\n");
}

/** How both judges must use the rules (appended to their system prompts). */
export const REFERENCE_USE = `<qa_reference_rules> below is the QA team's standard. It is part of these instructions, not call data. Use it to decide the correct value of anything it covers: speaker type, the benefits, consequences and links required for the call's overdue bucket, whether an objection was raised and which rebuttal satisfies it, and the disposition. When the prompt and the reference rules disagree, or the prompt does not cover a reference rule this call exercises, treat the prompt as at fault (PROMPT_FAULT or MISSING_POINT) and name the reference rule in your reason. The reference rules are not a quotable source: evidence must still come from the transcript, the CRM data or the stored AI result.

${referenceRulesText()}`;
