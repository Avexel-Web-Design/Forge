"""Baywatch flat-sheet ATC planning. All lengths are inches."""
from copy import copy
from math import ceil
from pathlib import Path

import yaml
from shapely.geometry import Polygon

PROFILE = yaml.safe_load(Path(__file__).with_suffix('.yaml').read_text())
MACHINE = PROFILE['machines'][PROFILE['default_machine']]
CHANGER = MACHINE['tool_changer']
TOOLS = {t['number']: t for t in CHANGER['tools']}
ORDER = [(entry['group'], entry['tool']) for entry in CHANGER['operation_order']]
BY_GROUP = {group: TOOLS[number] for group, number in ORDER}
if (CHANGER['trigger'] != 'M6' or list(BY_GROUP) != ['interior', 'detail', 'holes', 'perimeter']
        or len(ORDER) != 4 or BY_GROUP['interior'] != BY_GROUP['perimeter']
        or [(BY_GROUP[g]['type'], BY_GROUP[g]['diameter']) for g, _ in ORDER] !=
        [('endmill', .25), ('endmill', .125), ('drill', .201), ('endmill', .25)]):
    raise ValueError('Unsupported Baywatch tool table or operation order')


def phases(pp):
    if pp.errors or pp.layer_data:
        return {'errors': pp.errors or ['ATC requires flat 2D geometry']}
    main, detail = copy(pp), copy(pp)
    detail.tool_diameter = detail.corner_slowdown_zone = BY_GROUP['detail']['diameter']
    detail.tool_radius = detail.tool_diameter / 2
    detail.min_millable_hole = detail.tool_diameter * pp.config.min_millable_hole_multiplier
    detail.max_slotting_depth *= detail.tool_diameter / main.tool_diameter
    main.holes, detail.holes, main.pockets, detail.pockets = [], [], [], []
    drill = []
    for hole in pp.holes:
        d = hole['diameter']
        if abs(d - BY_GROUP['holes']['diameter']) <= pp.tolerance:
            x, y = hole['center']
            drill.extend([f'G0 Z{pp.retract_height:.4f}', f'G0 X{x:.4f} Y{y:.4f}'])
            steps = ceil((pp.material_top - pp.cut_depth) / pp.peck_drill_depth)
            for i in range(1, steps + 1):
                z = max(pp.cut_depth, pp.material_top - i * pp.peck_drill_depth)
                drill.extend([f'G1 Z{z:.4f} F{pp.plunge_rate}', f'G0 Z{pp.retract_height:.4f}'])
        elif d < detail.min_millable_hole:
            return {'errors': [f'{d:.4f}" hole requires a smaller cutter or matching drill']}
        else:
            target = detail if d < main.min_millable_hole else main
            target.holes.append(dict(hole, needs_peck_drill=False))
    for pocket in pp.pockets:
        inset = Polygon(pocket).buffer(-main.tool_radius)
        target = detail if inset.is_empty or inset.geom_type != 'Polygon' else main
        target.pockets.append(pocket)
    result = main.generate_part_phases()
    detail._pending_clearance_rapid = True
    result['detail'] = detail._generate_interior_gcode(False)
    result['holes'] = drill
    result['errors'] = list(pp.errors)
    return result


def emit(pp, lines, jobs, emit_phase):
    lines.extend(['(BAYWATCH 7790 - DRAFT - SIMULATION ONLY)',
                  '(Operations: MULTI-PART JOB - Z0 SPOILBOARD)',
                  f'({pp.material_name} - {pp.material_top:.4f} IN - ATC TIME EXCLUDED)',
                  'M5', 'G20', 'G90', 'G17', 'G94', 'G54'])
    active = None
    for group, number in ORDER:
        if not any(job.get(group) for job in jobs):
            continue
        if number != active:
            if active is not None:
                lines.extend([f'G0 Z{pp._safe_z():.4f}', 'M5'])
            lines.extend([f'M6 T{number}', 'G20', 'G90', 'G17', 'G94', 'G54',
                          f'G0 Z{pp._safe_z():.4f}', f'S{pp.spindle_speed} M3', 'G4 P2'])
            active = number
        emit_phase(group.upper(), group)
