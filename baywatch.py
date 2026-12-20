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


def features(pp):
    """Return features in optimized order, keyed by source entity, not travel order."""
    for hole in pp.holes:
        yield hole['feature'], hole
    for pocket in pp.pockets:
        yield pp.pocket_ids[id(pocket)], pocket
    if pp.perimeter:
        yield 'outer', pp.perimeter


def operations(pp, key, shape):
    if key == 'outer':
        return ['contour', 'skip']
    options = ['pocket', 'contour', 'skip']
    if key.startswith('h') and abs(shape['diameter'] - BY_GROUP['holes']['diameter']) <= pp.tolerance:
        options.insert(0, 'drill')
    return options


def drill_hole(pp, hole):
    x, y = hole['center']
    lines = [f'G0 Z{pp.retract_height:.4f}', f'G0 X{x:.4f} Y{y:.4f}']
    steps = ceil((pp.material_top - pp.cut_depth) / pp.peck_drill_depth)
    for i in range(1, steps + 1):
        z = max(pp.cut_depth, pp.material_top - i * pp.peck_drill_depth)
        lines.extend([f'G1 Z{z:.4f} F{pp.plunge_rate}', f'G0 Z{pp.retract_height:.4f}'])
    return lines


def phases(pp, plan=None):
    if pp.errors or pp.layer_data:
        return {'errors': pp.errors or ['ATC requires flat 2D geometry']}
    items = dict(features(pp))
    if plan is not None and (not isinstance(plan, dict) or plan.keys() != items.keys()):
        raise ValueError('Toolpath features changed. Reimport the part.')
    main, detail = copy(pp), copy(pp)
    detail.tool_diameter = detail.corner_slowdown_zone = BY_GROUP['detail']['diameter']
    detail.tool_radius = detail.tool_diameter / 2
    detail.min_millable_hole = detail.tool_diameter * pp.config.min_millable_hole_multiplier
    detail.max_slotting_depth *= detail.tool_diameter / main.tool_diameter
    if hasattr(pp, 'machine_settings'):
        settings = pp.machine_settings
        detail.max_slotting_depth = min(detail.max_slotting_depth, settings['detail_step'])
        main.max_slotting_depth = min(main.max_slotting_depth, settings['main_step'])
    result = {group: [] for group, _ in ORDER}
    result['tab_removal'] = []
    for key, shape in items.items():
        choice = plan[key] if plan is not None else {'operation': 'auto'}
        options = operations(pp, key, shape)
        if not isinstance(choice, dict) or choice.get('operation') not in ['auto', *options]:
            raise ValueError('Unsupported operation for this feature.')
        op = choice['operation']
        if op == 'skip':
            continue
        depth = choice.get('depth')
        if depth is not None and (type(depth) not in (float, int) or not .0001 <= depth <= pp.material_top - .0001):
            raise ValueError('Enter a positive depth below stock thickness or choose Through.')
        if op == 'auto' and (key == 'outer' or 'drill' in options):
            op = options[0]
        hole = key.startswith('h')
        if key == 'outer':
            group = 'perimeter'
        elif op == 'drill':
            group = 'holes'
        elif hole:
            if shape['diameter'] < detail.min_millable_hole:
                return {'errors': [f'{shape["diameter"]:.4f}" hole requires a smaller cutter or matching drill']}
            group = 'detail' if shape['diameter'] < main.min_millable_hole else 'interior'
        else:
            inset = Polygon(shape).buffer(-main.tool_radius)
            group = 'detail' if inset.is_empty or inset.geom_type != 'Polygon' else 'interior'

        cut = copy(detail if group == 'detail' else main)
        cut.holes, cut.pockets, cut.perimeter = [], [], None
        cut._pending_clearance_rapid = True
        cut._deferred_tab_positions = []
        if depth is not None:
            cut.cut_depth = pp.material_top - depth
            cut.tabs_enabled = False
        if op == 'drill':
            lines = drill_hole(cut, shape)
        elif key == 'outer':
            cut.perimeter = shape
            lines = cut.generate_part_phases()['perimeter']
        elif op == 'contour':
            ring = cut._tessellate_circle(*shape['center'], shape['diameter'] / 2) if hole else shape
            lines = cut._generate_contour_gcode(ring, 'pocket', -1, False, False)
        elif op == 'pocket':
            lines = (cut._generate_hole_gcode(*shape['center'], shape['diameter'])
                     if hole else cut._generate_pocket_gcode(shape))
        else:
            if hole:
                cut.holes = [dict(shape, needs_peck_drill=False)]
            else:
                cut.pockets = [shape]
            lines = cut._generate_interior_gcode(False)
        if not lines and not pp.errors:
            raise ValueError('Could not generate this feature with the installed tools.')
        result[group].extend(lines)
    result['errors'] = list(pp.errors)
    if not pp.errors and not any(result[group] for group, _ in ORDER):
        raise ValueError('Choose at least one operation for each part.')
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
        number = pp.tool_slots.get(number, number) if hasattr(pp, 'tool_slots') else number
        if number != active:
            if active is not None:
                lines.extend([f'G0 Z{pp._safe_z():.4f}', 'M5'])
            lines.extend([f'M6 T{number}', 'G20', 'G90', 'G17', 'G94', 'G54',
                          f'G0 Z{pp._safe_z():.4f}', f'S{pp.spindle_speed} M3', 'G4 P2'])
            active = number
        emit_phase(group.upper(), group)
