------------------------------ MODULE Launches ------------------------------
(* fw launches that come to a world and go, one after the other, with every  *)
(* message as late as DDS may bring it: hello, bye, a kill, a reset, and the *)
(* steps of lockstep (fw's sim-protocol.md). The world is core/server.py and *)
(* participants.py, a box is fw's src/ros/sim_world.cpp. Time is left out:   *)
(* what a timeout would do is not looked at, only what goes without one.     *)
(*   tests/check_model.sh                                                    *)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  Boxes,   \* of every launch
  Robot,   \* <<the robot of launch 1, of launch 2, ...>>: a robot's launches come one after the other, and their boxes
           \* have the same node names; those of two robots run side by side. 0: one that the world does not have
  Steps,   \* how many steps of an epoch are looked at
  Resets,  \* how often a person resets the world
  (* The rules under test: a set of names. Without one of them the world does what it did before it had the rule. *)
  Rules

AllRules == {
  "hold in a reset",      \* a hello in the other mode that comes during a reset waits for its end
  "forget by node",       \* a hello by a node name ends what waits of an earlier launch by that name
  "hold behind another",  \* a hello in the other mode that another launch is in the way of waits until that is gone
  "tell who came early",  \* boxes that may count from a lockstep epoch that has ended are told of a reset, once all are there
  "tell who came late",   \* and so are those that came during a reset, which does not wait for them: they heard nothing
  "from step 0",          \* a launch that came into an epoch under way starts with a reset, once it is there alone
  "stand for a hello",    \* a box that comes while the world passes steps without a word finds it standing at one
  "refuse first"          \* a hello that no mode of the world makes right neither switches it nor waits to
}
Has(rule) == rule \in Rules

Modes == {"realtime", "lockstep"}
Runs == Len(Robot)
Rb == (1..Runs) \X Boxes  \* a box of a run: <<run, box>>
SameNode(p, q) == p[2] = q[2] /\ Robot[p[1]] = Robot[q[1]]
Stranger(run) == Robot[run] = 0
None == [epoch |-> -1]

VARIABLES
  opened,   \* the mode the world was opened in
  wants,    \* the mode of each launch
  w,        \* the world
  bx,       \* each box
  graph,    \* the nodes the world sees in the ROS graph, by <<run, box>> (it sees only the box's name)
  resets,   \* how many resets a person has made
  missed    \* the world went on with a box that had not answered every step of the epoch
vars == <<opened, wants, w, bx, graph, resets, missed>>

------------------------------------------------------------------------------
(* The world: each operator is one of server.py's methods, from a state of   *)
(* the world to the next; `out` is what it publishes meanwhile.              *)

Say(W, m) == [W EXCEPT !.out = Append(@, m)]
(* A box that is there and that the world does not know yet may have read of *)
(* the lockstep epoch that ends with this message and count from it, or have *)
(* heard half of the reset that does.                                        *)
SayWorld(W) ==
  LET m == [mode |-> W.mode, epoch |-> W.epoch]
      a == [W EXCEPT !.world = m, !.early = IF W.world.mode = "lockstep" \/ w.resetting
                                            THEN {rb \in Rb : bx[rb].pc \in {"said", "active"}} \ W.joined ELSE @]
  IN Say(a, [op |-> "world"] @@ m)
SayStep(W) == LET m == [epoch |-> W.epoch, k |-> W.k] IN
  Say([W EXCEPT !.step = m, !.quiet = FALSE, !.stand = FALSE], [op |-> "step"] @@ m)

StartEpoch(W, announce) ==
  LET a == SayWorld([W EXCEPT !.k = 0, !.quiet = FALSE, !.stand = FALSE, !.resetting = FALSE, !.ready = {}, !.done = {}])
      b == IF announce THEN Say(a, [op |-> "start", epoch |-> W.epoch]) ELSE a
  IN IF W.mode = "lockstep" THEN SayStep(b) ELSE b
NewEpoch(W) == StartEpoch([W EXCEPT !.epoch = @ + 1], FALSE)
BeginReset(W) ==
  IF W.resetting THEN W
  ELSE Say([W EXCEPT !.epoch = @ + 1, !.resetting = TRUE, !.ready = {}, !.untold = {}, !.early = {}],
           [op |-> "reset", epoch |-> W.epoch + 1])
SwitchMode(W, mode) ==
  LET a == [W EXCEPT !.mode = mode, !.quiet = FALSE, !.stand = FALSE, !.done = {}] IN
  IF mode = "lockstep" THEN NewEpoch(a) ELSE SayWorld(a)

Launches(W) == {rb[1] : rb \in W.joined}
Complete(W, run) == \A b \in Boxes : <<run, b>> \in W.joined
NodeThere(rb) == \E q \in graph : SameNode(q, rb)

Follow(W) ==  \* follow_launches
  IF W.resetting THEN W
  ELSE IF W.joined # {} THEN
    IF \/ \E rb \in W.untold : Complete(W, rb[1])
       \/ /\ W.mode = "lockstep" /\ W.k > 0 /\ Has("from step 0")
          /\ \E run \in 1..Runs : Launches(W) = {run} /\ Complete(W, run) /\ W.since[run] = <<W.epoch, W.k>>
    THEN BeginReset(W) ELSE W
  ELSE IF W.mode # opened THEN SwitchMode(W, opened)
  ELSE IF W.mode = "lockstep" /\ W.k > 0 THEN NewEpoch(W)
  ELSE W

Drop(W, rbs) == [W EXCEPT !.joined = @ \ rbs, !.ready = @ \ rbs, !.done = @ \ rbs, !.untold = @ \ rbs]

Hello(W, rb) ==  \* _hello of a hello
  LET run == rb[1]
      a == [W EXCEPT !.held = @ \ (IF Has("forget by node") THEN {q \in Rb : SameNode(q, rb)} ELSE {rb}),
                     !.stand = @ \/ (W.quiet /\ Has("stand for a hello"))]
      old == {q \in a.joined : SameNode(q, rb) /\ q[1] # run}
      b == Drop(a, old)
      other == b.mode # wants[run] /\ ~(Stranger(run) /\ Has("refuse first"))
      alone == Launches(b) \subseteq {run}
      now == other /\ alone /\ ~b.resetting /\ NodeThere(rb)
      waits == other /\ ~now /\ (alone \/ Has("hold behind another")) /\ (~b.resetting \/ Has("hold in a reset"))
      c == IF now THEN SwitchMode(b, wants[run]) ELSE IF waits THEN [b EXCEPT !.held = @ \cup {rb}] ELSE b
      d == IF c.mode # wants[run] \/ Stranger(run) THEN Drop(c, {rb})
           ELSE [c EXCEPT !.joined = @ \cup {rb}, !.since[run] = IF run \in Launches(c) THEN @ ELSE <<c.epoch, c.k>>]
      early == Has("tell who came early") /\ rb \in d.early /\ d.mode = "lockstep"
      late == Has("tell who came late") /\ d.resetting
      e == IF rb \in d.joined /\ (early \/ late) THEN [d EXCEPT !.untold = @ \cup {rb}] ELSE d
  IN e
Bye(W, rb) == Drop([W EXCEPT !.held = @ \ {rb}], {rb})

------------------------------------------------------------------------------
Alive(rb) == bx[rb].pc \in {"said", "active"}

(* What the world publishes reaches every box that is there. /fw_sim/world   *)
(* and /fw_sim/step are latched with depth 1: a box has the newest, and that *)
(* it comes late is that the box acts late. /fw_sim/control comes one by one.*)
RECURSIVE Hears(_, _)
Hears(b, out) ==
  IF out = <<>> THEN b
  ELSE LET m == Head(out) IN
    Hears(CASE m.op = "world" -> IF b.pc = "said" THEN [b EXCEPT !.world = [mode |-> m.mode, epoch |-> m.epoch]] ELSE b
            [] m.op = "step" -> [b EXCEPT !.step = [epoch |-> m.epoch, k |-> m.k]]
            [] OTHER -> [b EXCEPT !.control = Append(@, m)], Tail(out))

(* The world does W; `boxes` are the boxes as they are then.                 *)
World(W, boxes) ==
  /\ w' = [W EXCEPT !.out = <<>>]
  /\ bx' = [rb \in Rb |-> IF boxes[rb].pc \in {"said", "active"} THEN Hears(boxes[rb], W.out) ELSE boxes[rb]]

Off == [pc |-> "off", said |-> <<>>, epoch |-> 0, world |-> None, step |-> None, control |-> <<>>,
        resetting |-> FALSE, owes |-> FALSE, last |-> None, first |-> 0, readyOut |-> -1, doneOut |-> None]
Init ==
  /\ opened \in Modes
  /\ wants \in [1..Runs -> Modes]
  /\ w = [mode |-> opened, epoch |-> 0, k |-> 0, resetting |-> FALSE, joined |-> {}, untold |-> {},
          since |-> [run \in 1..Runs |-> <<0, 0>>],  \* the step at which the first box of a launch came
          held |-> {}, early |-> {}, ready |-> {}, done |-> {}, out |-> <<>>, world |-> [mode |-> opened, epoch |-> 0],
          quiet |-> FALSE,  \* the boxes have not been told of step k: there is nothing for them at it
          stand |-> FALSE,  \* they are before the next one
          step |-> IF opened = "lockstep" THEN [epoch |-> 0, k |-> 0] ELSE None]
  /\ bx = [rb \in Rb |-> Off]
  /\ graph = {}
  /\ resets = 0
  /\ missed = FALSE

(* -- people ---------------------------------------------------------------- *)
(* A box starts once the launch before is over: it connects (the world and   *)
(* the step it finds are the latched ones) and says hello.                   *)
Starts(rb) ==
  /\ bx[rb].pc = "off"
  /\ \A q \in Rb : q[1] < rb[1] /\ Robot[q[1]] = Robot[rb[1]] => bx[q].pc = "gone"
  /\ bx' = [bx EXCEPT ![rb] = [Off EXCEPT
       !.pc = "said", !.said = <<"hello">>, !.epoch = w.world.epoch, !.world = w.world, !.step = w.step]]
  /\ UNCHANGED <<opened, wants, w, graph, resets, missed>>
Stops(rb) ==  \* the launch is stopped: a bye
  /\ Alive(rb)
  /\ bx' = [bx EXCEPT ![rb] = [Off EXCEPT !.pc = "gone", !.said = Append(bx[rb].said, "bye")]]
  /\ UNCHANGED <<opened, wants, w, graph, resets, missed>>
Killed(run) ==  \* no bye; a hello on its way still arrives
  /\ \E b \in Boxes : Alive(<<run, b>>)
  /\ bx' = [rb \in Rb |-> IF rb[1] = run /\ bx[rb].pc # "gone" THEN [Off EXCEPT !.pc = "gone", !.said = bx[rb].said]
                          ELSE bx[rb]]
  /\ UNCHANGED <<opened, wants, w, graph, resets, missed>>
PersonResets ==
  /\ resets < Resets
  /\ ~w.resetting
  /\ resets' = resets + 1
  /\ World(BeginReset(w), bx)
  /\ UNCHANGED <<opened, wants, graph, missed>>

(* -- the ROS graph --------------------------------------------------------- *)
NodeComes(rb) == Alive(rb) /\ rb \notin graph /\ graph' = graph \cup {rb}
                 /\ UNCHANGED <<opened, wants, w, bx, resets, missed>>
NodeGoes(rb) == bx[rb].pc = "gone" /\ rb \in graph /\ graph' = graph \ {rb}
                /\ UNCHANGED <<opened, wants, w, bx, resets, missed>>

(* -- a box ----------------------------------------------------------------- *)
Box(rb, b) == bx' = [bx EXCEPT ![rb] = b] /\ UNCHANGED <<opened, wants, w, graph, resets, missed>>
Activates(rb) ==  \* mode_taken: the world runs in the graph's mode; the box counts from that message's epoch
  LET b == bx[rb] IN
  /\ b.pc = "said" /\ b.world.mode = wants[rb[1]]
  /\ Box(rb, [b EXCEPT !.pc = "active", !.world = None, !.epoch = IF b.world.epoch > @ THEN b.world.epoch ELSE @])
HearsControl(rb) ==
  LET b == bx[rb]  m == Head(b.control)  a == [b EXCEPT !.control = Tail(@)] IN
  /\ Alive(rb) /\ b.control # <<>>
  /\ Box(rb, CASE m.op = "reset" /\ m.epoch > b.epoch -> [a EXCEPT !.epoch = m.epoch, !.resetting = TRUE, !.owes = TRUE]
               [] m.op = "start" /\ m.epoch = b.epoch -> [a EXCEPT !.resetting = FALSE]
               [] OTHER -> a)
SaysReady(rb) == bx[rb].pc = "active" /\ bx[rb].owes
                 /\ Box(rb, [bx[rb] EXCEPT !.owes = FALSE, !.readyOut = bx[rb].epoch])
Answers(rb) ==  \* the newest step of its epoch
  LET b == bx[rb] IN
  /\ b.pc = "active" /\ ~b.resetting /\ ~b.owes /\ b.step # None /\ b.step.epoch = b.epoch /\ b.step # b.last
  /\ Box(rb, [b EXCEPT !.last = b.step, !.doneOut = b.step, !.first = IF b.last.epoch = b.epoch THEN @ ELSE b.step.k])

(* -- the world ------------------------------------------------------------- *)
Sent(rb, field, nothing) == [bx EXCEPT ![rb][field] = nothing]
GetsHello(rb) ==  \* what a launch sent before it ended comes before what the next one sends
  /\ bx[rb].said # <<>> /\ \A q \in Rb : q[1] < rb[1] /\ Robot[q[1]] = Robot[rb[1]] => bx[q].said = <<>>
  /\ LET rest == [bx EXCEPT ![rb].said = Tail(@)] IN
     World(IF Head(bx[rb].said) = "hello" THEN Hello(w, rb) ELSE Bye(w, rb), rest)
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
RetriesHello(rb) ==
  /\ rb \in w.held /\ ~w.resetting
  /\ \/ /\ NodeThere(rb) /\ (w.mode = wants[rb[1]] \/ Launches(w) \subseteq {rb[1]})
        /\ World(Hello(w, rb), bx)
     \/ bx[rb].pc = "gone" /\ ~NodeThere(rb) /\ World([w EXCEPT !.held = @ \ {rb}], bx)
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
FollowsLaunches ==  \* prune, then follow_launches, as each turn does
  LET gone == {rb \in w.joined : bx[rb].pc = "gone" /\ ~NodeThere(rb)}
      next == Follow(Drop(w, gone)) IN
  /\ next # w
  /\ World(next, bx)
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
GetsReady(rb) ==
  /\ bx[rb].readyOut # -1
  /\ World(IF w.resetting /\ bx[rb].readyOut = w.epoch THEN [w EXCEPT !.ready = @ \cup {rb}] ELSE w,
           Sent(rb, "readyOut", -1))
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
GetsDone(rb) ==
  /\ bx[rb].doneOut # None
  /\ World(IF bx[rb].doneOut = [epoch |-> w.epoch, k |-> w.k] THEN [w EXCEPT !.done = @ \cup {rb}] ELSE w,
           Sent(rb, "doneOut", None))
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
EndsReset ==
  /\ w.resetting /\ (w.joined \ w.untold) \subseteq w.ready
  /\ World(StartEpoch(w, TRUE), bx)
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>
StepsOn ==  \* once the last step they were told of is done; `quiet`: there is nothing for them at this one
  /\ ~w.resetting /\ w.k < Steps
  /\ Follow(w) = w  \* each turn follows the launches last before it steps
  /\ w.mode = "lockstep" => \/ w.quiet /\ ~w.stand
                            \/ /\ ~w.quiet /\ w.joined # {} /\ w.joined \subseteq w.done
                               /\ \A run \in Launches(w) : Complete(w, run)
  /\ LET a == [w EXCEPT !.k = @ + 1, !.done = {}] IN
     IF w.mode = "lockstep" THEN \E quiet \in {w.k + 1 < Steps, FALSE} :
                                   World(IF quiet THEN [a EXCEPT !.quiet = TRUE] ELSE SayStep(a), bx)
                            ELSE World(a, bx)
  /\ missed' = (missed \/ (w.mode = "lockstep" /\ ~w.quiet /\ \E rb \in w.joined :
                             bx[rb].pc = "active" /\ bx[rb].last # [epoch |-> w.epoch, k |-> w.k]))
  /\ UNCHANGED <<opened, wants, graph, resets>>
Tells ==  \* of a step that was quiet: something is due before the next one, or a box has come
  /\ w.mode = "lockstep" /\ w.quiet /\ ~w.resetting
  /\ World(SayStep(w), bx)
  /\ UNCHANGED <<opened, wants, graph, resets, missed>>

(* What happens without a person: it comes to an end.                        *)
System ==
  \/ FollowsLaunches \/ EndsReset \/ StepsOn \/ Tells
  \/ \E rb \in Rb : \/ NodeComes(rb) \/ NodeGoes(rb)
                    \/ Activates(rb) \/ HearsControl(rb) \/ SaysReady(rb) \/ Answers(rb)
                    \/ GetsHello(rb) \/ RetriesHello(rb) \/ GetsReady(rb) \/ GetsDone(rb)
People ==
  \/ PersonResets
  \/ \E rb \in Rb : Starts(rb) \/ Stops(rb)
  \/ \E run \in 1..Runs : Killed(run)
Next == System \/ People
Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
(* No step is taken that a box has not answered the one before of.           *)
NoStepIsMissed == ~missed

(* When nothing is on its way any more, a launch that is all there has what  *)
(* it came for: the world runs in its mode, and in lockstep it has stepped   *)
(* with it, from step 0 unless another robot's launch was there before it.   *)
There(run) == \A b \in Boxes : Alive(<<run, b>>)
Served(run) ==
  /\ w.mode = wants[run] /\ ~w.resetting /\ Complete(w, run) /\ w.k = Steps
  /\ w.mode = "lockstep" => \A b \in Boxes : LET x == bx[<<run, b>>] IN
       /\ x.last = [epoch |-> w.epoch, k |-> Steps]
       /\ x.first = 0 \/ \E q \in 1..Runs : Robot[q] # Robot[run]
NobodyWaits ==
  \/ ENABLED System
  \/ \A run \in 1..Runs : There(run) /\ ~Stranger(run) =>
       Served(run) \/ \E q \in 1..Runs : There(q) /\ wants[q] # wants[run] /\ Served(q)

(* With no launch left, it is as it was opened.                              *)
BackAsOpened ==
  \/ ENABLED System
  \/ (\A rb \in Rb : bx[rb].pc \in {"off", "gone"})
     => w.joined = {} /\ w.held = {} /\ w.mode = opened /\ (opened = "lockstep" => w.k = 0)

(* A launch for a robot that the world does not have changes nothing there.  *)
StrangersChangeNothing ==
  [][\A rb \in Rb : Stranger(rb[1]) /\ (GetsHello(rb) \/ RetriesHello(rb))
       => /\ <<w.mode, w.epoch, w.k, w.resetting>>' = <<w.mode, w.epoch, w.k, w.resetting>>
          /\ rb \notin w'.held]_vars
=============================================================================
